// Minster More — web server
// Serves the public site and admin area, and handles the small number of
// things that must happen server-side: Stripe checkout, the Stripe webhook,
// and public form submissions (suggestions, votes, volunteers, reservations).

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');
const { adminCheck, calendarRoutes, startReminders, sendEmail, whenText } = require('./calendar');
const mail = require('./emails');

const {
  PORT = 3000,
  SITE_URL,
  SUPABASE_URL,
  SUPABASE_ANON_KEY,
  SUPABASE_SERVICE_ROLE_KEY,
  STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET,
} = process.env;

const db = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
  : null;
const STRIPE_KEY = (STRIPE_SECRET_KEY || '').trim().replace(/^["']|["']$/g, '');
// STRIPE_API_HOST is only for local testing against a stand-in Stripe (e.g. localhost:12111)
const stripeLocal = /^localhost:\d+$/.test(process.env.STRIPE_API_HOST || '') ? { host: 'localhost', port: Number(process.env.STRIPE_API_HOST.split(':')[1]), protocol: 'http' } : undefined;
const stripe = STRIPE_KEY ? new Stripe(STRIPE_KEY, stripeLocal) : null;
// Several webhooks (e.g. www and non-www) each have their own secret: allow a comma-separated list
const WEBHOOK_SECRETS = (STRIPE_WEBHOOK_SECRET || '').split(/[,\s]+/).map(v => v.trim().replace(/^["']|["']$/g, '')).filter(v => v.startsWith('whsec_'));
if (STRIPE_KEY && !/^(sk|rk)_(live|test)_/.test(STRIPE_KEY)) {
  console.warn('⚠ STRIPE_SECRET_KEY does not look like a secret key (should start sk_live_ or sk_test_).');
}

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------
const MAX_DONATION = 1_000_000; // £10,000 in pence
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const EASYFUNDRAISING_URL = 'https://www.easyfundraising.org.uk/causes/msptasouthwell/';

// The 50:50 Club is open by default for the current school term.
// Admins can name the term themselves, or type CLOSED to stop entries.
function currentTerm(label) {
  if (label && label.trim().toUpperCase() === 'CLOSED') return null;
  if (label && label.trim()) return label.trim();
  const now = new Date();
  const m = now.getMonth() + 1, y = now.getFullYear();
  return m >= 9 ? `Autumn term ${y}` : m <= 3 ? `Spring term ${y}` : `Summer term ${y}`;
}

function str(v, max = 200) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}
function int(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : NaN;
}
function needDb(res) {
  if (!db) { res.status(503).json({ error: 'The site is not connected to its database yet.' }); return true; }
  return false;
}
function origin(req) {
  return (SITE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
}

// Very small in-memory rate limiter for public form posts
const hits = new Map();
function rateLimit(limit = 20, windowMs = 60_000) {
  return (req, res, next) => {
    const key = `${req.ip}:${req.path}`;
    const now = Date.now();
    const list = (hits.get(key) || []).filter(t => now - t < windowMs);
    if (list.length >= limit) return res.status(429).json({ error: 'Too many requests — try again in a minute.' });
    list.push(now);
    hits.set(key, list);
    next();
  };
}
setInterval(() => hits.clear(), 10 * 60_000).unref();

// Short cache for the public data feed
let siteCache = null;
let siteCacheAt = 0;
function bustCache() { siteCache = null; }

async function ticketsTaken(eventId) {
  const [{ data: items }, { data: res }] = await Promise.all([
    db.from('order_items').select('qty, orders!inner(status)').eq('kind', 'ticket').eq('ref_id', eventId).eq('orders.status', 'paid'),
    db.from('reservations').select('qty').eq('event_id', eventId),
  ]);
  return (items || []).reduce((s, r) => s + r.qty, 0) + (res || []).reduce((s, r) => s + r.qty, 0);
}

// ---------------------------------------------------------------------
// Refreshment pre-orders
// ---------------------------------------------------------------------
const ROW_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
// "A-K", "A,B,C" or "A-H,J-K" → ['A',…]
function expandRows(spec) {
  const out = [];
  for (const part of String(spec || '').toUpperCase().split(',').map(x => x.trim()).filter(Boolean)) {
    const m = /^([A-Z]{1,2})\s*-\s*([A-Z]{1,2})$/.exec(part);
    if (m && m[1].length === 1 && m[2].length === 1) { const a = ROW_LETTERS.indexOf(m[1]), b = ROW_LETTERS.indexOf(m[2]); for (let i = a; i <= b; i++) out.push(ROW_LETTERS[i]); }
    else if (/^[A-Z]{1,2}$/.test(part)) out.push(part);
  }
  return [...new Set(out)];
}
function inSeatRange(spec, seat) {
  const n = parseInt(String(seat).replace(/\D/g, ''), 10);
  if (!Number.isFinite(n) || !/^\d+$/.test(String(seat).trim())) return false;
  return String(spec || '').split(',').some(part => {
    const m = /^\s*(\d+)\s*(?:-\s*(\d+))?\s*$/.exec(part); if (!m) return false;
    const a = +m[1], b = m[2] ? +m[2] : a; return n >= a && n <= b;
  });
}
function zoneFor(seating, row, seat) {
  const r = String(row || '').toUpperCase().trim();
  const z = (seating?.zones || []).find(z => expandRows(z.rows).includes(r) && inSeatRange(z.seats, seat));
  return z ? String(z.zone) : null;
}
function preorderState(ev) {
  if (!ev) return null;
  const now = Date.now();
  if (ev.status === 'closed' || (ev.closes_at && new Date(ev.closes_at) <= now)) return 'closed';
  if (ev.status === 'paused') return 'paused';
  if (ev.opens_at && new Date(ev.opens_at) > now) return 'soon';
  return ev.status === 'open' ? 'open' : null;
}
// The event shown on the website: not a draft, and not more than a day past
async function currentShopEvent(includeDraft = false) {
  let q = db.from('shop_events').select('*');
  if (!includeDraft) q = q.neq('status', 'draft');
  const { data, error } = await q.order('event_date', { ascending: false }).limit(5);
  if (error) throw error;
  const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  return (data || []).find(e => !e.event_date || e.event_date >= yesterday) || null;
}
async function shopAvailability(eventId) {
  const [{ data: stock }, { data: holds }] = await Promise.all([
    db.from('shop_stock').select('*').eq('event_id', eventId).order('sort'),
    db.from('shop_holds').select('stock_id,qty,status,expires_at').eq('event_id', eventId).in('status', ['held', 'sold']),
  ]);
  const used = {};
  const now = Date.now();
  for (const h of holds || []) if (h.status === 'sold' || new Date(h.expires_at) > now) used[h.stock_id] = (used[h.stock_id] || 0) + h.qty;
  return (stock || []).map(st => ({ ...st, used: used[st.id] || 0, left: Math.max(0, st.available - (used[st.id] || 0)) }));
}
// What goes to the seat and what is collected, as unit counts per stock item
function preorderSplit(items, products, stock) {
  const pById = Object.fromEntries(products.map(p => [p.id, p])), sById = Object.fromEntries(stock.map(s => [s.id, s]));
  const seat = {}, collect = {};
  for (const it of items.filter(i => i.kind === 'refreshment')) {
    for (const c of pById[it.ref_id]?.components || []) {
      const st = sById[c.stock_id]; if (!st) continue;
      const bag = st.delivery === 'collect' ? collect : seat;
      bag[st.name] = (bag[st.name] || 0) + c.qty * it.qty;
    }
  }
  return { seat, collect };
}
async function publicPreorder(preview = false) {
  const ev = await currentShopEvent(preview);
  let state = preorderState(ev);
  if (ev && preview && (ev.status === 'draft' || !state)) state = 'preview';
  if (!ev || !state) return null;
  const [{ data: products }, stock] = await Promise.all([
    db.from('shop_products').select('*').eq('event_id', ev.id).eq('active', true).order('sort'),
    shopAvailability(ev.id),
  ]);
  const byId = Object.fromEntries(stock.map(st => [st.id, st]));
  let ordersFull = false;
  if (ev.max_orders) {
    const { data: h } = await db.from('shop_holds').select('order_id,status,expires_at').eq('event_id', ev.id).in('status', ['held', 'sold']);
    ordersFull = new Set((h || []).filter(x => x.status === 'sold' || new Date(x.expires_at) > Date.now()).map(x => x.order_id)).size >= ev.max_orders;
  }
  return {
    id: ev.id, title: ev.title, event_date: ev.event_date, opens_at: ev.opens_at, closes_at: ev.closes_at,
    state: state === 'open' && ordersFull ? 'full' : state, collection_point: ev.collection_point,
    rows: expandRows(ev.seating?.rows || 'A-Z'), accessible: ev.seating?.accessible || null,
    products: (products || []).map(p => {
      const comps = (p.components || []).map(c => ({ ...c, st: byId[c.stock_id] })).filter(c => c.st && c.qty > 0);
      const max = comps.length ? Math.min(...comps.map(c => Math.floor(c.st.left / c.qty))) : 0;
      return {
        id: p.id, name: p.name, description: p.description, kind: p.kind, price_pence: p.price_pence,
        max: state === 'preview' ? 20 : Math.min(max, 20), sold_out: state === 'preview' ? false : max <= 0,
        alcohol: comps.some(c => c.st.alcohol),
        delivery: [...new Set(comps.map(c => c.st.delivery))],
      };
    }),
  };
}

// ---------------------------------------------------------------------
// Raffles
// ---------------------------------------------------------------------
async function raffleTicketsSold(raffleId) {
  const { count } = await db.from('raffle_tickets').select('id', { count: 'exact', head: true }).eq('raffle_id', raffleId);
  return count || 0;
}
const raffleOnSale = r => r && r.status === 'live' && new Date(r.draw_at) > new Date();
// The raffle shown on the website: one on sale, else the latest one (results stay up for 60 days)
async function publicRaffle() {
  const { data, error } = await db.from('raffles').select('*').neq('status', 'draft').order('draw_at', { ascending: false }).limit(5);
  if (error) throw error;
  const recent = (data || []).filter(r => r.status !== 'drawn' || new Date(r.draw_at) > Date.now() - 60 * 86400_000);
  const r = recent.find(raffleOnSale) || recent.find(x => x.status === 'live' || x.status === 'closed') || recent[0];
  if (!r) return null;
  const [{ data: prizes }, sold] = await Promise.all([
    db.from('raffle_prizes').select('*').eq('raffle_id', r.id).eq('approved', true).order('sort').order('created_at'),
    raffleTicketsSold(r.id),
  ]);
  const showResults = r.status === 'drawn' && r.results_published;
  return {
    id: r.id, title: r.title, blurb: r.blurb, ticket_price_pence: r.ticket_price_pence, draw_at: r.draw_at,
    min_age: r.min_age, promoter_name: r.promoter_name, promoter_address: r.promoter_address, registration: r.registration,
    status: r.status, on_sale: raffleOnSale(r) && (!r.max_tickets || sold < r.max_tickets),
    remaining: r.max_tickets ? Math.max(0, r.max_tickets - sold) : null, sold,
    results: showResults,
    prizes: (prizes || []).map(p => ({
      id: p.id, title: p.title, description: p.description, value_pence: p.value_pence, image_url: p.image_url,
      sponsor_name: p.sponsor_name, sponsor_url: p.sponsor_url, sponsor_logo_url: p.sponsor_logo_url,
      winner_number: showResults ? p.winner_number : null, winner_display: showResults ? p.winner_display : null,
    })),
  };
}

// ---------------------------------------------------------------------
// Stripe webhook (needs the raw body, so it's registered before JSON parsing)
// ---------------------------------------------------------------------
app.post('/api/stripe-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe || !WEBHOOK_SECRETS.length || !db) return res.status(503).end();
  let event;
  for (const secret of WEBHOOK_SECRETS) {
    try { event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], secret); break; } catch { /* try the next one */ }
  }
  if (!event) {
    console.error(`Webhook signature failed: STRIPE_WEBHOOK_SECRET in Railway doesn't match this Stripe webhook's signing secret. ` +
      `In Stripe → Developers → Webhooks, open the endpoint for ${req.get('host')}/api/stripe-webhook (live mode), reveal its signing secret and paste it into Railway. ` +
      `(${WEBHOOK_SECRETS.length} secret${WEBHOOK_SECRETS.length === 1 ? '' : 's'} set, starting ${WEBHOOK_SECRETS.map(s => s.slice(0, 10) + '…').join(', ') || 'none'})`);
    return res.status(400).send('Bad signature');
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
        await handlePaidSession(event.data.object);
        break;
      case 'checkout.session.expired': {
        const s = event.data.object;
        if (s.client_reference_id) {
          await db.from('orders').update({ status: 'expired' }).eq('id', s.client_reference_id).eq('status', 'pending');
          await db.from('shop_holds').update({ status: 'released' }).eq('order_id', s.client_reference_id).eq('status', 'held');
        }
        break;
      }
      case 'invoice.paid':
        await handleRenewal(event.data.object);
        break;
    }
    res.json({ received: true });
  } catch (err) {
    console.error('Webhook handling failed:', err);
    res.status(500).end(); // Stripe will retry
  }
});

async function handlePaidSession(s) {
  if (!['paid', 'no_payment_required'].includes(s.payment_status)) return false;
  const orderId = s.client_reference_id;
  if (!orderId) return false;
  const { data: order, error: readErr } = await db.from('orders').select('*').eq('id', orderId).single();
  if (readErr && readErr.code !== 'PGRST116') throw new Error('Could not read order: ' + readErr.message);
  if (!order || order.status === 'paid') return false;

  const email = s.customer_details?.email || null;
  const name = s.customer_details?.name || null;
  const customer = typeof s.customer === 'string' ? s.customer : s.customer?.id || null;
  const subscription = typeof s.subscription === 'string' ? s.subscription : s.subscription?.id || null;

  // Claim the order in one step, so the webhook, the thank-you page and the
  // admin sync can never record the same payment twice.
  const { data: claimed, error: claimErr } = await db.from('orders').update({
    status: 'paid', paid_at: new Date().toISOString(), stripe_session: s.id,
    email: email || order.email, name: order.preorder_event ? (order.name || name) : name, stripe_customer: customer, stripe_subscription: subscription,
  }).eq('id', orderId).neq('status', 'paid').select('id');
  if (claimErr) throw new Error('Could not mark order paid: ' + claimErr.message);
  if (!claimed?.length) return false;

  const items = order.items || [];
  if (order.preorder_event) await db.from('shop_holds').update({ status: 'sold' }).eq('order_id', orderId).in('status', ['held', 'released']);
  const donation = items.filter(i => i.kind === 'donation').reduce((t, i) => t + i.unit_pence * i.qty, 0);
  const membership = items.find(i => i.kind === 'membership');

  // Gift Aid declaration
  let giftAidId = null;
  if (order.gift_aid && (donation > 0 || membership)) {
    const { data: ga } = await db.from('gift_aid_declarations').insert({
      full_name: order.gift_aid.full_name, house: order.gift_aid.house,
      postcode: order.gift_aid.postcode, email, stripe_customer: customer,
    }).select('id').single();
    giftAidId = ga?.id || null;
  }

  // Line items (tickets, 50:50 numbers etc.)
  if (items.length) {
    await db.from('order_items').insert(items.map(i => ({
      order_id: orderId, kind: i.kind, ref_id: i.ref_id || null, label: i.label,
      qty: i.qty, unit_pence: i.unit_pence, term_label: i.term_label || null,
    })));
  }

  // Raffle tickets: give out numbers in order
  const raffles = {};
  for (const it of items.filter(i => i.kind === 'raffle')) {
    const { data: numbers, error: rErr } = await db.rpc('assign_raffle_tickets', { p_raffle: it.ref_id, p_order: orderId, p_qty: it.qty, p_name: name, p_email: email });
    if (rErr) { console.error('Could not assign raffle tickets', orderId, rErr.message); continue; }
    const { data: r } = await db.from('raffles').select('*').eq('id', it.ref_id).maybeSingle();
    if (r) raffles[r.id] = { raffle: r, numbers: numbers || [] };
  }

  // Donations and memberships go straight onto the totaliser
  const funds = [];
  if (donation > 0) funds.push({ amount_pence: donation, label: order.preorder_event ? 'Donation with refreshments pre-order' : 'Online donation', source: 'online', gift_aid_id: giftAidId, stripe_ref: `${s.id}:donation` });
  if (membership) funds.push({ amount_pence: membership.unit_pence, label: 'Future Makers — first month', source: 'online', gift_aid_id: giftAidId, stripe_ref: `${s.id}:membership` });
  if (funds.length) {
    const { error: fundErr } = await db.from('funds').upsert(funds, { onConflict: 'stripe_ref', ignoreDuplicates: true });
    if (fundErr) console.error('Could not add payment to totaliser', orderId, fundErr.message);
  }

  if (membership && order.wall_name) {
    await db.from('supporters').insert({ name: order.wall_name, kind: 'future_maker', approved: false });
  }
  if (membership && subscription) {
    // Remember the Gift Aid declaration so monthly renewals can be claimed too
    try {
      await stripe.subscriptions.update(subscription, { metadata: { order_id: orderId, gift_aid_id: giftAidId || '' } });
    } catch (err) {
      console.error('Could not tag subscription', subscription, err.message);
    }
  }
  bustCache();

  // Pre-order confirmation (what comes to the seat, what to collect)
  if (order.preorder_event) {
    if (process.env.RESEND_API_KEY && (email || order.email)) {
      try {
        const [{ data: ev }, { data: products }, { data: stock }] = await Promise.all([
          db.from('shop_events').select('*').eq('id', order.preorder_event).single(),
          db.from('shop_products').select('id,components').eq('event_id', order.preorder_event),
          db.from('shop_stock').select('id,name,delivery').eq('event_id', order.preorder_event),
        ]);
        const split = preorderSplit(items, products || [], stock || []);
        await sendEmail({ to: email || order.email, ...mail.preorderThanks({ name: order.name, ref: order.ref, ev, order, items, split, giftAid: Boolean(order.gift_aid) }) });
      } catch (err) { console.error('Pre-order email failed', orderId, err.message); }
    }
    return true;
  }

  // Branded thank-you (Stripe sends the payment receipt separately)
  if (process.env.RESEND_API_KEY && email) {
    try {
      const ticketIds = items.filter(i => i.kind === 'ticket').map(i => i.ref_id);
      const events = {};
      if (ticketIds.length) {
        const { data: evs } = await db.from('events').select('id,title,blurb,starts_at,location').in('id', ticketIds);
        for (const e of evs || []) events[e.id] = e;
      }
      const onlyTickets = items.every(i => i.kind === 'ticket');
      await sendEmail({
        ...mail.paymentThanks({ name, items, giftAid: Boolean(order.gift_aid), wallName: order.wall_name, events, raffles, totalPence: order.total_pence }),
        to: email, replyTo: onlyTickets ? 'events@minstermore.org.uk' : 'finance@minstermore.org.uk',
      });
    } catch (err) {
      console.error('Payment thank-you email failed:', err.message);
    }
  }
  return true;
}

async function handleRenewal(inv) {
  if (inv.billing_reason !== 'subscription_cycle' || !inv.amount_paid) return;
  const meta = inv.subscription_details?.metadata || inv.parent?.subscription_details?.metadata || {};
  await db.from('funds').upsert({
    amount_pence: inv.amount_paid,
    label: 'Future Makers — monthly',
    source: 'online',
    gift_aid_id: meta.gift_aid_id || null,
    stripe_ref: inv.id,
  }, { onConflict: 'stripe_ref', ignoreDuplicates: true });
  bustCache();
}

// ---------------------------------------------------------------------
// A local business offers a raffle prize (logo sent as a data URL)
// ---------------------------------------------------------------------
const LOGO_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/gif': 'gif' };
app.post('/api/raffle-offer', rateLimit(5), express.json({ limit: '3mb' }), async (req, res) => {
  if (needDb(res)) return;
  const b = req.body || {};
  const business = str(b.business, 120), contact = str(b.contact_name, 120), email = str(b.email, 200);
  const prize = str(b.prize, 140), description = str(b.description, 800), phone = str(b.phone, 40);
  let url = str(b.website, 300);
  const value = int(b.value);
  if (!business || !prize) return res.status(400).json({ error: 'Add your business name and the prize.' });
  if (!contact || !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Add your name and a valid email so we can thank you.' });
  if (url && !/^https?:\/\//i.test(url)) url = 'https://' + url;
  if (url && !/^https?:\/\/[^\s<>"]+\.[^\s<>"]+$/i.test(url)) url = null;
  const { data: open } = await db.from('raffles').select('id,status,draw_at').in('status', ['draft', 'live']).order('draw_at').limit(5);
  const target = (open || []).find(r => new Date(r.draw_at) > new Date());
  let logoUrl = null;
  const m = /^data:(image\/[a-z+.-]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.logo || ''));
  if (m && LOGO_TYPES[m[1]]) {
    const bytes = Buffer.from(m[2], 'base64');
    if (bytes.length > 2 * 1024 * 1024) return res.status(400).json({ error: 'The logo must be under 2MB.' });
    const path = `raffle/${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${LOGO_TYPES[m[1]]}`;
    const { error: upErr } = await db.storage.from('files').upload(path, bytes, { contentType: m[1], upsert: false });
    if (!upErr) logoUrl = db.storage.from('files').getPublicUrl(path).data.publicUrl;
    else console.error('Logo upload failed:', upErr.message);
  }
  const { error } = await db.from('raffle_prizes').insert({
    raffle_id: target ? target.id : null, title: prize, description: description || null,
    value_pence: Number.isFinite(value) && value > 0 ? Math.min(value, 25000) * 100 : null,
    sponsor_name: business, sponsor_url: url || null, sponsor_logo_url: logoUrl,
    contact_name: contact, contact_email: email, contact_phone: phone || null, approved: false, sort: 100,
  });
  if (error) return res.status(500).json({ error: 'Could not send that — please email hello@minstermore.org.uk.' });
  res.json({ ok: true });
  if (process.env.RESEND_API_KEY) {
    sendEmail({ ...mail.committeeNotice({
      subject: `Raffle prize offered: ${business}`,
      heading: `${mail.esc(business)} has offered a raffle prize`,
      intro: 'A local business filled in the prize form on the website. Approve it in the admin area to show it on the raffle page.',
      rows: [
        ['Prize', `<b>${mail.esc(prize)}</b>`], ['Value', Number.isFinite(value) && value > 0 ? `£${value}` : ''],
        ['Details', mail.esc(description)], ['Contact', mail.esc(contact)],
        ['Email', `<a href="mailto:${mail.esc(email)}" style="color:#131f35;">${mail.esc(email)}</a>`], ['Phone', mail.esc(phone)],
        ['Website', url ? mail.esc(url) : ''], ['Logo', logoUrl ? 'Uploaded' : 'Not sent'],
      ],
      cta: { label: 'Open the raffle in admin', href: `${mail.SITE}/admin` },
    }), replyTo: email }).catch(e => console.error('Prize offer email failed:', e.message));
  }
});

// ---------------------------------------------------------------------
// Everything else uses JSON
// ---------------------------------------------------------------------
app.use(express.json({ limit: '50kb' }));

// Public config for the admin page (the anon key is safe to expose)
app.get('/config.js', (req, res) => {
  res.type('application/javascript').set('Cache-Control', 'no-store').send(
    `window.MM_CONFIG = ${JSON.stringify({ supabaseUrl: SUPABASE_URL || '', supabaseAnonKey: SUPABASE_ANON_KEY || '' })};`
  );
});

// All public content in one request
app.get('/api/site', async (req, res) => {
  if (needDb(res)) return;
  if (siteCache && Date.now() - siteCacheAt < 15_000) return res.json(siteCache);
  try {
    const since = new Date(Date.now() - 12 * 3600_000).toISOString();
    const [settings, funds, pots, ideas, votes, events, news, committee, documents, supporters] = await Promise.all([
      db.from('settings').select('year_label,target_pence,easyfundraising_url,coop_url,fifty_term_label').eq('id', 1).single(),
      db.from('funds').select('amount_pence'),
      db.from('pots').select('*').order('sort').order('created_at'),
      db.from('ideas').select('*').eq('status', 'approved'),
      db.from('votes').select('idea_id'),
      db.from('events').select('*').eq('published', true).gte('starts_at', since).order('starts_at'),
      db.from('news').select('id,title,body,published_on').order('published_on', { ascending: false }).limit(6),
      db.from('committee').select('id,name,role,photo_url,sort').order('sort'),
      db.from('documents').select('*').order('doc_date', { ascending: false, nullsFirst: false }),
      db.from('supporters').select('*').eq('approved', true).order('created_at'),
    ]);
    const firstError = [settings, funds, pots, ideas, votes, events, news, committee, documents, supporters].find(r => r.error);
    if (firstError) throw firstError.error;

    const voteMap = {};
    for (const v of votes.data) voteMap[v.idea_id] = (voteMap[v.idea_id] || 0) + 1;
    const raffle = await publicRaffle().catch(err => { console.error('Raffle load failed:', err.message); return null; });
    const preorderEv = await currentShopEvent().catch(() => null);
    const preorder = preorderEv && preorderState(preorderEv) ? { title: preorderEv.title, state: preorderState(preorderEv), closes_at: preorderEv.closes_at, opens_at: preorderEv.opens_at, event_date: preorderEv.event_date } : null;

    // Only public fields leave the server: planning notes, private files and
    // unapproved supporters are never sent to the website.
    const evs = await Promise.all(events.data.map(async e => ({
      id: e.id, title: e.title, blurb: e.blurb, starts_at: e.starts_at, location: e.location,
      price_pence: e.price_pence, capacity: e.capacity,
      booking: e.booking || 'online', price_note: e.price_note || null,
      remaining: e.capacity && (e.booking || 'online') === 'online' ? Math.max(0, e.capacity - await ticketsTaken(e.id)) : null,
    })));
    // Volunteer roles with how many places are left (never volunteer names)
    if (evs.length) {
      const ids = evs.map(e => e.id);
      const [{ data: roles, error: rErr }, { data: sgn }] = await Promise.all([
        db.from('volunteer_roles').select('id,event_id,title,description,needed,sort').in('event_id', ids).order('sort').order('created_at'),
        db.from('volunteer_signups').select('role_id').in('event_id', ids),
      ]);
      if (!rErr) {
        const filled = {};
        for (const x of sgn || []) filled[x.role_id] = (filled[x.role_id] || 0) + 1;
        for (const e of evs) {
          e.roles = (roles || []).filter(r => r.event_id === e.id)
            .map(r => ({ id: r.id, title: r.title, description: r.description, needed: r.needed, filled: Math.min(r.needed, filled[r.id] || 0) }));
        }
      }
    }
    const potsOut = pots.data.map(p => ({
      id: p.id, title: p.title, blurb: p.blurb, goal_pence: p.goal_pence, raised_pence: p.raised_pence,
      status: p.status, sort: p.sort, funded_year: p.funded_year || null,
    }));
    const docsOut = documents.data.filter(d => !d.private && d.file_url)
      .map(d => ({ id: d.id, title: d.title, category: d.category, doc_date: d.doc_date, file_url: d.file_url }));
    const supportersOut = supporters.data
      .map(x => ({ id: x.id, name: x.name, kind: x.kind, tier: x.tier, note: x.note, url: x.url, logo_url: x.logo_url || null }));

    siteCache = {
      settings: {
        ...settings.data,
        easyfundraising_url: settings.data.easyfundraising_url || EASYFUNDRAISING_URL,
        fifty_term_label: currentTerm(settings.data.fifty_term_label),
      },
      raised_pence: funds.data.reduce((s, f) => s + f.amount_pence, 0),
      pots: potsOut,
      raffle,
      preorder,
      ideas: ideas.data.map(i => ({ id: i.id, title: i.title, blurb: i.blurb, cost_pence: i.cost_pence, who: i.who, kind: i.kind || 'fund', created_at: i.created_at, votes: voteMap[i.id] || 0 })).sort((a, b) => b.votes - a.votes),
      events: evs,
      news: news.data,
      committee: committee.data,
      documents: docsOut,
      supporters: supportersOut,
      payments: Boolean(stripe),
    };
    siteCacheAt = Date.now();
    res.set('Cache-Control', 'no-store').json(siteCache);
  } catch (err) {
    console.error('/api/site failed:', err);
    res.status(500).json({ error: 'Could not load the site content.' });
  }
});

app.post('/api/vote', rateLimit(30), async (req, res) => {
  if (needDb(res)) return;
  const ideaId = str(req.body.idea_id, 64);
  const voter = str(req.body.voter, 64);
  if (!ideaId || voter.length < 16) return res.status(400).json({ error: 'Invalid vote.' });
  const { data: idea } = await db.from('ideas').select('id').eq('id', ideaId).eq('status', 'approved').maybeSingle();
  if (!idea) return res.status(404).json({ error: 'That suggestion is no longer open.' });
  const { error } = await db.from('votes').insert({ idea_id: ideaId, voter });
  if (error && error.code === '23505') return res.status(409).json({ error: 'You have already voted for that one.' });
  if (error) return res.status(500).json({ error: 'Could not save your vote.' });
  bustCache();
  res.json({ ok: true });
});

const IDEA_WHO = ['Student', 'Parent / carer', 'Staff', 'Local business', 'Community member'];
app.post('/api/suggest', rateLimit(5), async (req, res) => {
  if (needDb(res)) return;
  const title = str(req.body.title, 120);
  const blurb = str(req.body.blurb, 600);
  const who = IDEA_WHO.includes(req.body.who) ? req.body.who : 'Parent / carer';
  const kind = req.body.kind === 'raise' ? 'raise' : 'fund';
  const costPounds = int(req.body.cost);
  if (!title) return res.status(400).json({ error: 'Give it a title first.' });
  const row = {
    title, blurb: blurb || null, who, kind, status: 'pending',
    cost_pence: Number.isFinite(costPounds) && costPounds > 0 ? Math.min(costPounds, 1_000_000) * 100 : null,
  };
  let { error } = await db.from('ideas').insert(row);
  // Before the 2026-11-12 migration runs there's no "kind" column: save without it
  if (error && /kind/.test(error.message || '')) {
    delete row.kind;
    if (kind === 'raise') row.title = ('Fundraising idea: ' + title).slice(0, 140);
    ({ error } = await db.from('ideas').insert(row));
  }
  if (error) return res.status(500).json({ error: 'Could not save your idea.' });
  res.json({ ok: true });
});

app.post('/api/volunteer', rateLimit(5), async (req, res) => {
  if (needDb(res)) return;
  const name = str(req.body.name, 120);
  const email = str(req.body.email, 200);
  const help = str(req.body.help, 120);
  const phone = str(req.body.phone, 40);
  const child = req.body.child_at_school === true;
  if (!name || !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Add your name and a valid email.' });
  if (phone && !/^[0-9+()\-\s]{7,}$/.test(phone)) return res.status(400).json({ error: 'That phone number doesn’t look right.' });
  if (req.body.consent !== true) return res.status(400).json({ error: 'Please tick the box to say we can contact you about volunteering.' });
  let { error } = await db.from('volunteers').insert({ name, email, help, phone: phone || null, child_at_school: child, consent: true });
  if (error && /column/i.test(error.message)) {
    // database not yet updated: keep the extra details in the "help" field
    ({ error } = await db.from('volunteers').insert({ name, email, help: [help, phone && `Phone: ${phone}`, child && 'Child at the school'].filter(Boolean).join(' · ') }));
  }
  if (error) return res.status(500).json({ error: 'Could not send that — please email team@minstermore.org.uk.' });
  res.json({ ok: true });

  if (process.env.RESEND_API_KEY) {
    // Upcoming published events that still need helpers, for the thank-you email
    let upcoming = [];
    try {
      const { data: evs } = await db.from('events').select('id,title,starts_at,location').eq('published', true).gte('starts_at', new Date().toISOString()).order('starts_at').limit(12);
      const ids = (evs || []).map(e => e.id);
      if (ids.length) {
        const [{ data: roles }, { data: sg }] = await Promise.all([
          db.from('volunteer_roles').select('id,event_id,needed').in('event_id', ids),
          db.from('volunteer_signups').select('role_id').in('event_id', ids),
        ]);
        const taken = {}; for (const x of sg || []) taken[x.role_id] = (taken[x.role_id] || 0) + 1;
        const open = new Set((roles || []).filter(r => (taken[r.id] || 0) < r.needed).map(r => r.event_id));
        upcoming = evs.filter(e => open.has(e.id));
      }
    } catch (e) { /* rota not set up yet */ }
    sendEmail({ ...mail.volunteerRegistrationThanks({ name, help, upcoming }), to: email, replyTo: 'team@minstermore.org.uk' })
      .catch(e => console.error('Volunteer thank-you email failed:', e.message));
    sendEmail({ ...mail.committeeNotice({
      subject: `New volunteer: ${name}`,
      heading: `${mail.esc(name)} has offered to volunteer`,
      intro: 'Someone filled in the volunteer form on the website.',
      rows: [
        ['Can help with', mail.esc(help)],
        ['Email', `<a href="mailto:${mail.esc(email)}" style="color:#131f35;">${mail.esc(email)}</a>`],
        ['Phone', mail.esc(phone)],
        ['Child at school', child ? 'Yes' : ''],
      ],
      cta: { label: 'Open volunteers in admin', href: `${mail.SITE}/admin` },
    }), replyTo: email }).catch(e => console.error('Volunteer notification email failed:', e.message));
  }
});

app.post('/api/volunteer-signup', rateLimit(8), async (req, res) => {
  if (needDb(res)) return;
  const roleIds = Array.isArray(req.body.role_ids) ? req.body.role_ids.map(x => str(x, 64)).filter(Boolean).slice(0, 10) : [];
  const name = str(req.body.name, 120);
  const email = str(req.body.email, 200).toLowerCase();
  const phone = str(req.body.phone, 40);
  const note = str(req.body.note, 500);
  const child = req.body.child_at_school === true;
  if (!roleIds.length) return res.status(400).json({ error: 'Choose at least one thing you can help with.' });
  if (!name || !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Add your name and a valid email.' });
  if (phone && !/^[0-9+()\-\s]{7,}$/.test(phone)) return res.status(400).json({ error: 'That phone number doesn’t look right.' });
  if (req.body.consent !== true) return res.status(400).json({ error: 'Please tick the box to say we can contact you about volunteering.' });

  const { data: roles, error: rErr } = await db.from('volunteer_roles').select('*, events!inner(id,title,starts_at,location,published)').in('id', roleIds);
  if (rErr || !roles || roles.length !== roleIds.length) return res.status(404).json({ error: 'One of those roles is no longer available. Please refresh the page.' });
  const ev = roles[0].events;
  if (roles.some(r => r.event_id !== ev.id) || !ev.published || new Date(ev.starts_at) < new Date()) {
    return res.status(400).json({ error: 'That event is no longer taking volunteers.' });
  }
  const { data: existing } = await db.from('volunteer_signups').select('role_id,email').in('role_id', roleIds);
  for (const r of roles) {
    const taken = (existing || []).filter(x => x.role_id === r.id);
    if (taken.some(x => x.email.toLowerCase() === email)) return res.status(409).json({ error: `You're already signed up for “${r.title}”.` });
    if (taken.length >= r.needed) return res.status(409).json({ error: `Sorry, “${r.title}” is now full. Please choose another role.` });
  }
  const { error } = await db.from('volunteer_signups').insert(roles.map(r => ({
    role_id: r.id, event_id: ev.id, name, email, phone: phone || null, child_at_school: child, note: note || null, consent: true,
  })));
  if (error && error.code === '23505') return res.status(409).json({ error: 'You’re already signed up for one of those.' });
  if (error) return res.status(500).json({ error: 'Could not save your sign-up — please email team@minstermore.org.uk.' });
  bustCache();
  res.json({ ok: true });

  // Emails (after responding, so a slow email never holds up the volunteer)
  if (process.env.RESEND_API_KEY) {
    const { data: fullEv } = await db.from('events').select('id,title,blurb,starts_at,location').eq('id', ev.id).maybeSingle();
    const thanks = mail.eventSignupThanks({ name, ev: fullEv || ev, roles, note });
    sendEmail({ ...thanks, to: email, replyTo: 'team@minstermore.org.uk' })
      .catch(e => console.error('Volunteer confirmation email failed:', e.message));
    sendEmail({ ...mail.committeeNotice({
      subject: `New volunteer for ${ev.title}: ${name}`,
      heading: `${mail.esc(name)} is helping at ${mail.esc(ev.title)}`,
      intro: `A new volunteer signed up on the website for <b>${mail.esc(ev.title)}</b>, ${mail.esc(mail.fmtDate(ev.starts_at))}.`,
      rows: [
        ['Role' + (roles.length > 1 ? 's' : ''), roles.map(r => `<b>${mail.esc(r.title)}</b>`).join('<br>')],
        ['Email', `<a href="mailto:${mail.esc(email)}" style="color:#131f35;">${mail.esc(email)}</a>`],
        ['Phone', mail.esc(phone)],
        ['Child at school', child ? 'Yes' : ''],
        ['Note', mail.esc(note)],
      ],
      cta: { label: 'Open the volunteer rota', href: `${mail.SITE}/admin` },
    }), replyTo: email }).catch(e => console.error('Volunteer notification email failed:', e.message));
  }
});

app.post('/api/reserve', rateLimit(10), async (req, res) => {
  if (needDb(res)) return;
  const eventId = str(req.body.event_id, 64);
  const name = str(req.body.name, 120);
  const email = str(req.body.email, 200);
  const qty = int(req.body.qty);
  if (!name || !EMAIL_RE.test(email) || !(qty >= 1 && qty <= 20)) return res.status(400).json({ error: 'Add your name, email and number of places.' });
  const { data: ev } = await db.from('events').select('*').eq('id', eventId).eq('published', true).maybeSingle();
  if (!ev || ev.price_pence > 0 || (ev.booking && ev.booking !== 'online')) return res.status(404).json({ error: 'That event can’t be reserved.' });
  if (new Date(ev.starts_at) < new Date()) return res.status(400).json({ error: 'That event has already started.' });
  if (ev.capacity && (await ticketsTaken(ev.id)) + qty > ev.capacity) return res.status(409).json({ error: 'Sorry, there aren’t enough places left.' });
  const { error } = await db.from('reservations').insert({ event_id: ev.id, name, email, qty });
  if (error) return res.status(500).json({ error: 'Could not save your reservation.' });
  bustCache();
  res.json({ ok: true });
  if (process.env.RESEND_API_KEY) {
    sendEmail({ ...mail.reservationConfirm({ name, ev, qty }), to: email, replyTo: 'events@minstermore.org.uk' })
      .catch(err => console.error('Reservation email failed:', err.message));
  }
});

// Future Makers can change or cancel their membership through Stripe's
// customer portal. Set STRIPE_PORTAL_LINK to the portal's login link.
app.get('/manage-membership', (req, res) => {
  if (process.env.STRIPE_PORTAL_LINK) return res.redirect(302, process.env.STRIPE_PORTAL_LINK);
  res.type('html').send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Manage your membership · Minster More</title>
<body style="margin:0;background:#f8f5ee;font:16px/1.6 Arial,sans-serif;color:#131f35;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px">
<div style="background:#fff;border-radius:18px;padding:32px;max-width:460px"><p style="font:800 22px Arial;margin:0 0 16px">minster more<span style="color:#e2875e">+</span></p>
<h1 style="font:800 24px Arial;margin:0 0 10px">Manage your Future Makers membership</h1>
<p>To change or cancel your membership, email <a href="mailto:finance@minstermore.org.uk?subject=Future%20Makers%20membership" style="color:#131f35;font-weight:700">finance@minstermore.org.uk</a> from the address you signed up with and we'll sort it straight away.</p>
<p><a href="/" style="color:#131f35">Back to the website</a></p></div></body>`);
});

// Create a Stripe Checkout session from the basket. Prices always come from
// the database, never from the browser.
app.post('/api/checkout', rateLimit(10), async (req, res) => {
  if (needDb(res)) return;
  if (!stripe) return res.status(503).json({ error: 'Online payments aren’t switched on yet.' });

  const input = Array.isArray(req.body.items) ? req.body.items.slice(0, 20) : [];
  if (!input.length) return res.status(400).json({ error: 'Your basket is empty.' });

  const { data: settings } = await db.from('settings').select('*').eq('id', 1).single();
  const items = [];
  const lineItems = [];
  let hasMembership = false;

  try {
    for (const it of input) {
      if (it.kind === 'donation') {
        const amount = int(it.amount_pence);
        if (!(amount >= 100 && amount <= MAX_DONATION)) throw new Error('Donations can be between £1 and £10,000.');
        items.push({ kind: 'donation', label: 'Donation', qty: 1, unit_pence: amount });
        lineItems.push({ quantity: 1, price_data: { currency: 'gbp', unit_amount: amount, product_data: { name: 'Donation to Minster More' } } });
      } else if (it.kind === 'ticket') {
        const qty = int(it.qty);
        if (!(qty >= 1 && qty <= 10)) throw new Error('Up to 10 tickets per event.');
        const { data: ev } = await db.from('events').select('*').eq('id', str(it.event_id, 64)).eq('published', true).maybeSingle();
        if (!ev || ev.price_pence <= 0 || (ev.booking && ev.booking !== 'online')) throw new Error('One of those events is no longer on sale.');
        if (new Date(ev.starts_at) < new Date()) throw new Error(`${ev.title} has already started.`);
        if (ev.capacity && (await ticketsTaken(ev.id)) + qty > ev.capacity) throw new Error(`Not enough tickets left for ${ev.title}.`);
        const when = new Date(ev.starts_at).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Europe/London' });
        items.push({ kind: 'ticket', ref_id: ev.id, label: ev.title, qty, unit_pence: ev.price_pence });
        lineItems.push({ quantity: qty, price_data: { currency: 'gbp', unit_amount: ev.price_pence, product_data: { name: `${ev.title} — ticket`, description: when + (ev.location ? `, ${ev.location}` : '') } } });
      } else if (it.kind === 'membership') {
        if (hasMembership) continue;
        hasMembership = true;
        items.push({ kind: 'membership', label: 'Future Makers membership', qty: 1, unit_pence: 1000 });
        lineItems.push({ quantity: 1, price_data: { currency: 'gbp', unit_amount: 1000, recurring: { interval: 'month' }, product_data: { name: 'Future Makers — £10 a month' } } });
      } else if (it.kind === 'raffle') {
        const qty = int(it.qty);
        const { data: r } = await db.from('raffles').select('*').eq('id', str(it.raffle_id, 64)).maybeSingle();
        if (!raffleOnSale(r)) throw new Error('That raffle isn’t selling tickets any more.');
        if (it.age_ok !== true) throw new Error(`You must be ${r.min_age} or over to buy raffle tickets.`);
        if (!(qty >= 1 && qty <= 100)) throw new Error('Up to 100 raffle tickets at a time.');
        if (r.max_tickets && (await raffleTicketsSold(r.id)) + qty > r.max_tickets) throw new Error('Not enough raffle tickets left.');
        const drawText = new Date(r.draw_at).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Europe/London' });
        items.push({ kind: 'raffle', ref_id: r.id, label: /raffle/i.test(r.title) ? `${r.title} ticket` : `${r.title} raffle ticket`, qty, unit_pence: r.ticket_price_pence });
        lineItems.push({ quantity: qty, price_data: { currency: 'gbp', unit_amount: r.ticket_price_pence, product_data: { name: /raffle/i.test(r.title) ? `${r.title} ticket` : `${r.title} — raffle ticket`, description: `Draw: ${drawText}. Promoted by Minster More.` } } });
      } else if (it.kind === 'fifty') {
        const qty = int(it.qty);
        const term = currentTerm(settings?.fifty_term_label);
        if (!term) throw new Error('The 50:50 Club isn’t open for entries right now.');
        if (it.over18 !== true) throw new Error('You must be 18 or over to join the 50:50 Club.');
        if (!(qty >= 1 && qty <= 20)) throw new Error('Up to 20 numbers each.');
        items.push({ kind: 'fifty', label: '50:50 Club number', qty, unit_pence: 1000, term_label: term });
        lineItems.push({ quantity: qty, price_data: { currency: 'gbp', unit_amount: 1000, product_data: { name: `50:50 Club number — ${term}` } } });
      }
    }
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  if (!items.length) return res.status(400).json({ error: 'Your basket is empty.' });

  // Optional Gift Aid declaration (applies to donations and Future Makers only)
  let giftAid = null;
  const ga = req.body.gift_aid;
  if (ga && items.some(i => i.kind === 'donation' || i.kind === 'membership')) {
    const full_name = str(ga.full_name, 120);
    const house = str(ga.house, 120);
    const postcode = str(ga.postcode, 12).toUpperCase();
    if (!full_name || !house || !postcode) return res.status(400).json({ error: 'Gift Aid needs your full name, house name or number, and postcode.' });
    giftAid = { full_name, house, postcode };
  }
  const wallName = hasMembership ? str(req.body.wall_name, 80) || null : null;

  const total = items.reduce((t, i) => t + i.unit_pence * i.qty, 0);
  const { data: order, error } = await db.from('orders')
    .insert({ items, gift_aid: giftAid, wall_name: wallName, total_pence: total })
    .select('id').single();
  if (error) return res.status(500).json({ error: 'Could not start checkout.' });

  const onlyDonation = items.every(i => i.kind === 'donation');
  const base = origin(req);
  try {
    const params = {
      mode: hasMembership ? 'subscription' : 'payment',
      line_items: lineItems,
      client_reference_id: order.id,
      metadata: { order_id: order.id },
      success_url: `${base}/?paid=1&session_id={CHECKOUT_SESSION_ID}#/thanks`,
      cancel_url: `${base}/#/${onlyDonation ? 'give' : 'basket'}`,
      ...(hasMembership ? {} : { submit_type: onlyDonation ? 'donate' : 'pay' }),
    };
    // Use the payment methods switched on in the Stripe dashboard (cards,
    // Apple Pay, Google Pay…). If none are available yet, fall back to cards.
    let session;
    try {
      session = await stripe.checkout.sessions.create(params);
    } catch (err) {
      if (err.type !== 'StripeInvalidRequestError' || !/payment method/i.test(err.message)) throw err;
      session = await stripe.checkout.sessions.create({ ...params, payment_method_types: ['card'] });
    }
    await db.from('orders').update({ stripe_session: session.id }).eq('id', order.id);
    res.json({ url: session.url });
  } catch (err) {
    console.error('Stripe checkout failed:', err.type, err.code, err.message);
    let msg = 'Could not reach the payment provider — please try again.';
    if (err.type === 'StripeAuthenticationError') msg = 'Payments are not set up correctly (the Stripe secret key was rejected). Please let finance@minstermore.org.uk know.';
    else if (err.type === 'StripePermissionError') msg = 'Payments are not set up correctly (the Stripe key does not have permission). Please let finance@minstermore.org.uk know.';
    else if (err.type === 'StripeInvalidRequestError') msg = `Stripe could not start checkout: ${err.message}`;
    res.status(502).json({ error: msg });
  }
});

// ---------------------------------------------------------------------
// Back-up to the webhook: confirm a payment straight from Stripe
// ---------------------------------------------------------------------
async function confirmSession(id) {
  const s = await stripe.checkout.sessions.retrieve(id);
  return { session: s, recorded: await handlePaidSession(s) };
}

// Called by the thank-you page, so the totaliser updates even if the webhook is late or misconfigured
app.post('/api/confirm-payment', rateLimit(20), async (req, res) => {
  const id = str(req.body.session_id, 200);
  if (!stripe || !db || !/^cs_[A-Za-z0-9_]+$/.test(id || '')) return res.status(400).json({ error: 'Bad request' });
  try {
    const { session } = await confirmSession(id);
    res.json({ paid: ['paid', 'no_payment_required'].includes(session.payment_status) });
  } catch (err) {
    console.error('Confirm payment failed:', err.message);
    res.status(502).json({ error: 'Could not confirm yet' });
  }
});

// Admin → Payments → "Check Stripe": picks up any payment the webhook missed
const requireAdmin = adminCheck(db);
app.post('/api/admin/stripe-sync', async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  if (!stripe) return res.status(400).json({ error: 'STRIPE_SECRET_KEY is not set in Railway.' });
  const since = new Date(Date.now() - 45 * 864e5).toISOString();
  const { data: pending, error } = await db.from('orders').select('id,stripe_session')
    .eq('status', 'pending').not('stripe_session', 'is', null).gte('created_at', since).limit(200);
  if (error) return res.status(500).json({ error: error.message });
  let recorded = 0, unpaid = 0, failed = 0, lastError = null;
  for (const o of pending || []) {
    try {
      const { session, recorded: r } = await confirmSession(o.stripe_session);
      if (r) recorded++;
      else if (session.status === 'expired') { await db.from('orders').update({ status: 'expired' }).eq('id', o.id).eq('status', 'pending'); unpaid++; }
      else unpaid++;
    } catch (err) { failed++; lastError = err.message; }
  }
  // Webhook health, where the key is allowed to see it
  let webhooks = null;
  try {
    const list = await stripe.webhookEndpoints.list({ limit: 20 });
    webhooks = list.data.map(w => ({ url: w.url, status: w.status }));
  } catch { /* restricted keys often can't read this */ }
  res.json({ checked: (pending || []).length, recorded, unpaid, failed, lastError, webhookSecretSet: WEBHOOK_SECRETS.length > 0, webhooks });
});

// ---------------------------------------------------------------------
// Visitor counts (no cookies). Each browser gets an anonymous code for the
// day from its connection + browser + a secret that changes daily, so the
// same person is one visitor per day and can't be followed across days.
// ---------------------------------------------------------------------
const BOT_RE = /bot|crawl|spider|slurp|preview|headless|lighthouse|monitor|pingdom|uptime|curl|wget|python|axios|node-fetch|facebookexternalhit|embedly|whatsapp|validator/i;
function londonDay(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
app.post('/api/hit', rateLimit(120), async (req, res) => {
  res.status(204).end();
  try {
    const ua = req.get('user-agent') || '';
    if (!db || !ua || BOT_RE.test(ua)) return;
    const day = londonDay();
    const secret = crypto.createHmac('sha256', SUPABASE_SERVICE_ROLE_KEY || 'mm').update('visits:' + day).digest();
    const visitor = crypto.createHmac('sha256', secret).update((req.ip || '') + '|' + ua + '|' + (req.get('accept-language') || '')).digest('base64url').slice(0, 22);
    const page = str(req.body && req.body.page, 60).replace(/[^\w\-\/]/g, '') || 'home';
    await db.rpc('record_site_visit', { p_day: day, p_visitor: visitor, p_page: page });
  } catch (err) { /* counting must never break the site */ }
});
app.get('/api/admin/visits', async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  const days = Math.min(Math.max(int(req.query.days) || 90, 7), 400);
  const from = londonDay(new Date(Date.now() - (days - 1) * 864e5));
  const { data, error } = await db.rpc('site_visit_stats', { p_from: from });
  if (error) return res.status(500).json({ error: /function|does not exist|schema cache/i.test(error.message) ? 'Run the 2026-12-12-site-visits.sql update in Supabase first.' : error.message });
  // Earlier numbers imported from Google Analytics (optional table)
  const ga = await db.from('site_visits_ga').select('day,users').gte('day', from).order('day');
  res.json({ from, today: londonDay(), days: (data || []).map(r => ({ day: r.day, visitors: Number(r.visitors), views: Number(r.views) })), ga: ga.error ? [] : ga.data });
});

// Committee calendar feed and admin calendar link
calendarRoutes(app, db);

// ---------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------
app.use('/vendor/supabase', express.static(path.dirname(require.resolve('@supabase/supabase-js/dist/umd/supabase.js')), { maxAge: '7d' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], maxAge: '5m' }));
// ---------------------------------------------------------------------
// Refreshment pre-orders: menu and checkout
// ---------------------------------------------------------------------
app.get('/api/refreshments', async (req, res) => {
  if (needDb(res)) return;
  try { res.json({ preorder: await publicPreorder(req.query.preview === '1'), payments: Boolean(stripe) }); }
  catch (err) { console.error('Refreshments load failed:', err.message); res.json({ preorder: null, payments: Boolean(stripe) }); }
});

const REF_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const makeRef = () => 'MM' + Array.from(crypto.randomBytes(4), b => REF_CHARS[b % REF_CHARS.length]).join('');
app.post('/api/refreshments/checkout', rateLimit(10), async (req, res) => {
  if (needDb(res)) return;
  if (!stripe) return res.status(503).json({ error: 'Online payments aren’t set up yet.' });
  const b = req.body || {};
  const { data: ev } = await db.from('shop_events').select('*').eq('id', str(b.event_id, 64)).maybeSingle();
  const state = preorderState(ev);
  if (state !== 'open') return res.status(400).json({ error: state === 'soon' ? 'Pre-orders haven’t opened yet.' : 'Online pre-orders are now closed. Refreshments will still be available to purchase at our stalls on the evening.' });
  const name = str(b.name, 100), email = str(b.email, 200).toLowerCase(), row = str(b.row, 4).toUpperCase(), seat = str(b.seat, 8);
  if (!name) return res.status(400).json({ error: 'Add your name.' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Add a valid email address for your confirmation.' });
  if (!row || !seat) return res.status(400).json({ error: 'Add your row and seat number so we can find you.' });
  const { data: products } = await db.from('shop_products').select('*').eq('event_id', ev.id).eq('active', true);
  const { data: stock } = await db.from('shop_stock').select('*').eq('event_id', ev.id);
  const pById = Object.fromEntries((products || []).map(p => [p.id, p])), sById = Object.fromEntries((stock || []).map(x => [x.id, x]));
  const items = [], lineItems = [], need = {};
  let alcohol = false;
  for (const l of Array.isArray(b.lines) ? b.lines.slice(0, 30) : []) {
    const p = pById[str(l.product_id, 64)], qty = int(l.qty);
    if (!p) return res.status(400).json({ error: 'Something in your order is no longer on the menu. Please refresh the page.' });
    if (!(qty >= 1 && qty <= 20)) return res.status(400).json({ error: 'Up to 20 of each item.' });
    items.push({ kind: 'refreshment', ref_id: p.id, label: p.name, qty, unit_pence: p.price_pence });
    lineItems.push({ quantity: qty, price_data: { currency: 'gbp', unit_amount: p.price_pence, product_data: { name: p.name, ...(p.description ? { description: p.description } : {}) } } });
    for (const c of p.components || []) {
      if (!sById[c.stock_id]) continue;
      need[c.stock_id] = (need[c.stock_id] || 0) + c.qty * qty;
      if (sById[c.stock_id].alcohol) alcohol = true;
    }
  }
  if (!items.length) return res.status(400).json({ error: 'Add something to your order first.' });
  if (alcohol && b.over18 !== true) return res.status(400).json({ error: 'Please confirm you’re 18 or over to order alcohol.' });
  const donation = int(b.donation_pence);
  if (Number.isFinite(donation) && donation > 0) {
    if (donation < 100 || donation > 100000) return res.status(400).json({ error: 'Donations can be from £1 to £1,000.' });
    items.push({ kind: 'donation', label: 'Donation to Minster More', qty: 1, unit_pence: donation });
    lineItems.push({ quantity: 1, price_data: { currency: 'gbp', unit_amount: donation, product_data: { name: 'Donation to Minster More', description: 'Thank you for making more possible for Minster students.' } } });
  }
  let giftAid = null;
  if (donation > 0 && b.gift_aid) {
    const full_name = str(b.gift_aid.full_name, 100), house = str(b.gift_aid.house, 100), postcode = str(b.gift_aid.postcode, 10).toUpperCase();
    if (!full_name || !house || !postcode) return res.status(400).json({ error: 'For Gift Aid, add your full name, house name or number and postcode.' });
    giftAid = { full_name, house, postcode };
  }
  const total = items.reduce((t, i) => t + i.unit_pence * i.qty, 0);
  const zone = zoneFor(ev.seating, row, seat);
  const { data: order, error } = await db.from('orders').insert({
    items, gift_aid: giftAid, total_pence: total, name, email, preorder_event: ev.id, ref: makeRef(), seat_row: row, seat_number: seat, zone,
  }).select('*').single();
  if (error) return res.status(500).json({ error: 'Could not start your order. Please try again.' });
  const holdErr = (await db.rpc('hold_shop_stock', { p_event: ev.id, p_order: order.id, p_lines: Object.entries(need).map(([stock_id, qty]) => ({ stock_id, qty })) })).data;
  if (holdErr) { await db.from('orders').delete().eq('id', order.id); return res.status(409).json({ error: holdErr }); }
  const base = origin(req);
  try {
    const params = {
      mode: 'payment', line_items: lineItems, client_reference_id: order.id, customer_email: email,
      metadata: { order_id: order.id, preorder_ref: order.ref },
      expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
      success_url: `${base}/?paid=1&preorder=${order.ref}&session_id={CHECKOUT_SESSION_ID}#/thanks`,
      cancel_url: `${base}/#/refreshments`, submit_type: 'pay',
    };
    let session;
    try { session = await stripe.checkout.sessions.create(params); }
    catch (err) {
      if (err.type !== 'StripeInvalidRequestError' || !/payment method/i.test(err.message)) throw err;
      session = await stripe.checkout.sessions.create({ ...params, payment_method_types: ['card'] });
    }
    await db.from('orders').update({ stripe_session: session.id }).eq('id', order.id);
    res.json({ url: session.url });
  } catch (err) {
    console.error('Pre-order checkout failed:', err.type, err.message);
    await db.from('shop_holds').update({ status: 'released' }).eq('order_id', order.id);
    await db.from('orders').delete().eq('id', order.id);
    res.status(502).json({ error: 'Could not reach the payment provider. Please try again.' });
  }
});

// Admin → Refreshments: what each paid order needs at the seat and from collection
app.get('/api/admin/refreshments/:id/orders', async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  const id = str(req.params.id, 64);
  const [{ data: orders }, { data: products }, { data: stock }] = await Promise.all([
    db.from('orders').select('id,ref,name,email,seat_row,seat_number,zone,items,total_pence,gift_aid,paid_at,delivered_at,collected_at').eq('preorder_event', id).eq('status', 'paid').order('paid_at'),
    db.from('shop_products').select('id,components').eq('event_id', id),
    db.from('shop_stock').select('id,name,delivery').eq('event_id', id),
  ]);
  res.json({ orders: (orders || []).map(o => ({ ...o, ...preorderSplit(o.items || [], products || [], stock || []) })) });
});

// Admin → Raffle → Draw: picks a different ticket at random for each prize
app.post('/api/admin/raffle-draw', async (req, res) => {
  const who = await requireAdmin(req, res);
  if (!who) return;
  const id = str(req.body.raffle_id, 64);
  const { data: r } = await db.from('raffles').select('*').eq('id', id).maybeSingle();
  if (!r) return res.status(404).json({ error: 'Raffle not found.' });
  if (r.status === 'drawn') return res.status(400).json({ error: 'This raffle has already been drawn.' });
  if (r.status === 'live' && new Date(r.draw_at) > new Date()) return res.status(400).json({ error: 'Close ticket sales before drawing.' });
  const [{ data: tickets }, { data: prizes }] = await Promise.all([
    db.from('raffle_tickets').select('number').eq('raffle_id', id),
    db.from('raffle_prizes').select('id,title,sort,created_at').eq('raffle_id', id).eq('approved', true).order('sort').order('created_at'),
  ]);
  if (!prizes?.length) return res.status(400).json({ error: 'Add at least one prize first.' });
  const pool = (tickets || []).map(t => t.number);
  if (!pool.length) return res.status(400).json({ error: 'No tickets have been sold.' });
  // Claim the draw first so two admins clicking at once can't both draw
  const { data: claimed } = await db.from('raffles').update({ status: 'drawn', drawn_at: new Date().toISOString(), drawn_by: who }).eq('id', id).neq('status', 'drawn').select('id');
  if (!claimed?.length) return res.status(400).json({ error: 'This raffle has already been drawn.' });
  const results = [];
  for (const p of prizes) {
    if (!pool.length) break;
    const n = pool.splice(crypto.randomInt(pool.length), 1)[0];
    await db.from('raffle_prizes').update({ winner_number: n }).eq('id', p.id);
    results.push({ prize_id: p.id, number: n });
  }
  bustCache();
  res.json({ ok: true, results, unawarded: prizes.length - results.length });
});

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => {
  console.log(`Minster More running on port ${PORT}`);
  if (!db) console.warn('⚠ SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set — content will not load.');
  if (!stripe) console.warn('⚠ STRIPE_SECRET_KEY not set — payments are switched off.');
  startReminders(db);
});
