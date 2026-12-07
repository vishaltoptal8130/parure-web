// ─────────────────────────────────────────────────────────────────────
// Netlify Function: waitlist.js
// ─────────────────────────────────────────────────────────────────────
// Phase 1 — Waitlist flow for Parure La Plee
//
// What this function does:
//   Double opt-in, so nobody is subscribed with an address they don't own:
//   1. POST { email } from the site form. Bot checks run first (honeypot
//      field + minimum time on page). A real request gets ONE confirmation
//      email; no contact is created yet.
//   2. GET ?token=... (the link in that email) shows a "Confirm" button.
//      It is a button, not an auto-confirm, because corporate mail scanners
//      open every link in an email.
//   3. POST token=... (the button) creates the contact in Resend, then sends
//      the welcome email, the catch-up issues and the admin notification.
//
// Environment variables required (set in Netlify Dashboard):
//   - RESEND_API_KEY      — Your Resend API key
//   - RESEND_AUDIENCE_ID  — Your Resend Audience ID
//   - RESEND_FROM_EMAIL   — Verified sender (e.g. "The Season Letter <anne@parureapp.com>")
//
// The Resend Audience is the single source of truth for the waitlist.
// Weekly issues still go out as Resend Broadcasts; this function only
// backfills issues whose send date is already in the past.
// ─────────────────────────────────────────────────────────────────────

import { Resend } from 'resend';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { sendCatchUpEmails } from '../lib/seasonLetterSchedule.js';

// ── Initialize Resend client (runs once per cold start) ──────────────
const resend = new Resend(process.env.RESEND_API_KEY);

// ── Load the welcome email HTML template at cold start ───────────────
let welcomeEmailHtml = '';
try {
  const templatePath = resolve(process.cwd(), 'emails', 'season_letter_welcome_template.html');
  welcomeEmailHtml = readFileSync(templatePath, 'utf-8');
  console.log('[waitlist] ✓ Welcome email template loaded successfully');
} catch (err) {
  console.error('[waitlist] ✗ Failed to load welcome email template:', err.message);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// ── Double opt-in token ───────────────────────────────────────────────
// Stateless: email + expiry signed with an HMAC. The key is derived from
// RESEND_API_KEY so no extra env var is needed (set OPTIN_SECRET to override).
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_FORM_MS = 2500;

function optinKey() {
  return createHash('sha256')
    .update('parure-optin:' + (process.env.OPTIN_SECRET || process.env.RESEND_API_KEY || ''))
    .digest();
}

function signToken(email) {
  const payload = Buffer.from(JSON.stringify({ e: email, x: Date.now() + TOKEN_TTL_MS })).toString('base64url');
  const sig = createHmac('sha256', optinKey()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function readToken(token) {
  const [payload, sig] = String(token || '').split('.');
  if (!payload || !sig) return null;
  const expected = createHmac('sha256', optinKey()).update(payload).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const { e, x } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!e || !isValidEmail(e) || typeof x !== 'number' || x < Date.now()) return null;
    return e;
  } catch {
    return null;
  }
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function confirmEmailHtml(link) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Confirm your subscription</title></head>
<body style="margin:0;padding:48px 16px;background:#E9E4DA;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;color:#3A3733;">
  <div style="max-width:560px;margin:0 auto;background:#FAF8F5;padding:40px;text-align:center;">
    <div style="font-size:12px;letter-spacing:5px;color:#B08D57;font-weight:600;">PARURE LA PLEE</div>
    <h1 style="font-family:Georgia,serif;font-weight:400;font-size:28px;color:#1E1D1B;margin:16px 0 8px;">Confirm your subscription</h1>
    <div style="width:64px;height:2px;background:#B08D57;margin:0 auto 24px;"></div>
    <p style="font-size:15px;line-height:1.7;margin:0 0 28px;">Someone asked to receive the Parure La Plee newsletter at this address. If it was you, confirm below and we'll start sending style tips and updates.</p>
    <a href="${link}" style="display:inline-block;background:#1E1D1B;color:#FAF8F5;text-decoration:none;font-size:13px;letter-spacing:1.5px;padding:15px 34px;font-weight:500;">CONFIRM SUBSCRIPTION</a>
    <p style="font-size:13px;line-height:1.7;color:#7d776c;margin:28px 0 0;">If you didn't sign up, ignore this email. You won't be subscribed and won't hear from us again.</p>
  </div>
</body></html>`;
}

function confirmEmailText(link) {
  return `Confirm your subscription to Parure La Plee

Someone asked to receive the Parure La Plee newsletter at this address. If it was you, confirm here:
${link}

If you didn't sign up, ignore this email. You won't be subscribed and won't hear from us again.`;
}

function pageResponse(title, bodyHtml, status = 200) {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="robots" content="noindex"><title>${title} | Parure La Plee</title></head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;background:#EEE7DD;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;color:#3A3733;">
  <main style="max-width:480px;width:100%;background:#FAF8F5;padding:44px 36px;text-align:center;border-radius:20px;">
    <div style="font-size:12px;letter-spacing:5px;color:#B08D57;font-weight:600;">PARURE LA PLEE</div>
    <h1 style="font-family:Georgia,serif;font-weight:400;font-size:28px;color:#1E1D1B;margin:16px 0 18px;">${title}</h1>
    ${bodyHtml}
  </main>
</body></html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

const homeLink = '<p style="margin:28px 0 0;"><a href="https://parure.app/" style="color:#1E1D1B;font-size:14px;">Back to parure.app</a></p>';
const invalidLinkPage = () => pageResponse(
  'This link has expired',
  `<p style="font-size:15px;line-height:1.7;margin:0;">Confirmation links last 7 days. Sign up again on the website and we'll send you a new one.</p>${homeLink}`,
  400
);

// ── Meta Conversions API (CAPI) Helper ──────────────────────────────
async function sendMetaCapiEvent({ email, eventId, fbp, fbc, fbclid, req, context }) {
  const pixelId = process.env.META_PIXEL_ID || '1027413000094780';
  const accessToken = process.env.META_CAPI_TOKEN || 'EAAWNmZCOIgKoBSM84ZAlBan7AuUPlwVYFAQ6DtlHygvYyLxC6wWUXTGZAEPB4sxplOtTVTWlcpb6CZAbwsrzZAzqIroIA9weGx6savyuLdMXJcAJfm5MEiVPI8YI3g1CdZBxni7pNVDwmOhDwgi7y5UrMvVzJzH8KfwWRlvriBZCX4C8PoYjlE0O3tb45AjUi2UxgZDZD';

  if (!pixelId || !accessToken) {
    console.warn('[waitlist] Meta CAPI: Missing pixelId or accessToken');
    return;
  }

  try {
    const hashedEmail = createHash('sha256').update(email.trim().toLowerCase()).digest('hex');

    // Extract headers for IP and User-Agent
    let clientIp = req.headers?.get('x-forwarded-for') || req.headers?.get('x-nf-client-connection-ip') || context?.ip || '';
    if (clientIp.includes(',')) {
      clientIp = clientIp.split(',')[0].trim();
    }
    const userAgent = req.headers?.get('user-agent') || '';
    const referer = req.headers?.get('referer') || 'https://parure.app/';

    let clickId = (fbc || '').trim();
    const rawFbclid = (fbclid || '').trim();
    if (!clickId && rawFbclid) {
      clickId = `fb.1.${Math.floor(Date.now() / 1000)}.${rawFbclid}`;
    }

    const payload = {
      data: [
        {
          event_name: 'Lead',
          event_time: Math.floor(Date.now() / 1000),
          event_id: eventId || `lead_server_${Date.now()}`,
          event_source_url: referer,
          action_source: 'website',
          user_data: {
            em: [hashedEmail],
            ...(clientIp ? { client_ip_address: clientIp } : {}),
            ...(userAgent ? { client_user_agent: userAgent } : {}),
            ...((fbp || '').trim() ? { fbp: fbp.trim() } : {}),
            ...(clickId ? { fbc: clickId } : {}),
          },
          custom_data: {
            content_name: 'Waitlist Signup'
          }
        }
      ]
    };

    const res = await fetch(`https://graph.facebook.com/v18.0/${pixelId}/events?access_token=${accessToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (res.ok) {
      console.log('[waitlist] ✓ Meta CAPI Lead event sent successfully:', data);
    } else {
      console.error('[waitlist] ✗ Meta CAPI error response:', data);
    }
  } catch (err) {
    console.error('[waitlist] ✗ Failed to send Meta CAPI event:', err.message);
  }
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders,
    },
  });
}

export default async (req, context) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  // Link in the confirmation email: show the confirm button.
  if (req.method === 'GET') {
    const token = new URL(req.url).searchParams.get('token');
    const email = readToken(token);
    if (!email) return invalidLinkPage();
    return pageResponse(
      'Confirm your subscription',
      `<p style="font-size:15px;line-height:1.7;margin:0 0 26px;">Subscribe <strong>${escapeHtml(email)}</strong> to the Parure La Plee newsletter?</p>
      <form method="POST" action="/.netlify/functions/waitlist">
        <input type="hidden" name="token" value="${escapeHtml(token)}">
        <button type="submit" style="background:#1E1D1B;color:#FAF8F5;border:0;border-radius:999px;font-size:15px;padding:15px 34px;cursor:pointer;">Confirm subscription</button>
      </form>${homeLink}`
    );
  }

  if (req.method !== 'POST') {
    return jsonResponse({ success: false, error: 'Method not allowed' }, 405);
  }

  // The confirm button posts a form; the site's signup form posts JSON.
  if ((req.headers.get('content-type') || '').includes('application/x-www-form-urlencoded')) {
    const form = new URLSearchParams(await req.text());
    const email = readToken(form.get('token'));
    if (!email) return invalidLinkPage();
    const result = await subscribeConfirmed(email);
    if (!result.ok) {
      return pageResponse('Something went wrong', `<p style="font-size:15px;line-height:1.7;margin:0;">We couldn't confirm your subscription just now. Please try the link again in a few minutes.</p>${homeLink}`, 500);
    }
    return pageResponse(
      result.isNew ? "You're subscribed" : "You're already subscribed",
      `<p style="font-size:15px;line-height:1.7;margin:0;">${result.isNew ? "Welcome to Parure La Plee. Your first letter is on its way to your inbox." : 'This address is already on our list. Nothing else to do.'}</p>${homeLink}`
    );
  }

  let email, eventId, fbp, fbc, fbclid, honeypot, elapsed;
  try {
    const body = await req.json();
    email = body.email?.trim().toLowerCase();
    eventId = body.eventId;
    fbp = body.fbp;
    fbc = body.fbc;
    fbclid = body.fbclid;
    honeypot = body.website;
    elapsed = Number(body.elapsed);
  } catch (err) {
    console.error('[waitlist] ✗ Invalid JSON body:', err.message);
    return jsonResponse({ success: false, error: 'Invalid request body' }, 400);
  }

  // Bot checks. Answer exactly like a real signup so bots learn nothing.
  if (honeypot || !Number.isFinite(elapsed) || elapsed < MIN_FORM_MS) {
    console.warn(`[waitlist] ✗ Bot signup dropped (honeypot=${Boolean(honeypot)}, elapsed=${elapsed}): ${email}`);
    return jsonResponse({ success: true, message: 'Check your inbox to confirm.' });
  }

  if (!email || !isValidEmail(email)) {
    console.warn('[waitlist] ✗ Invalid email received:', email);
    return jsonResponse({ success: false, error: 'A valid email is required' }, 400);
  }

  console.log(`[waitlist] → Sending confirmation to: ${email}`);

  // Send server-side Meta CAPI Lead Event (non-blocking)
  sendMetaCapiEvent({ email, eventId, fbp, fbc, fbclid, req, context }).catch(err => {
    console.error('[waitlist] ✗ Meta CAPI background error:', err);
  });

  const fromEmail = process.env.RESEND_FROM_EMAIL || 'Parure La Plee <anne@parureapp.com>';
  const link = `${new URL(req.url).origin}/.netlify/functions/waitlist?token=${signToken(email)}`;
  const day = new Date().toISOString().slice(0, 10);

  try {
    const { error } = await resend.emails.send(
      {
        from: fromEmail,
        to: [email],
        subject: 'Confirm your subscription to Parure La Plee',
        html: confirmEmailHtml(link),
        text: confirmEmailText(link),
      },
      // At most one confirmation per address per day, however often the form is hit.
      { idempotencyKey: `optin:${email}:${day}` }
    );
    if (error) console.error('[waitlist] ✗ Confirmation send error:', JSON.stringify(error));
  } catch (err) {
    console.error('[waitlist] ✗ Confirmation send exception:', err.message);
  }

  return jsonResponse({ success: true, message: 'Check your inbox to confirm.' });
};

// Runs only after the person clicks Confirm: add the contact, then welcome,
// catch-up and the admin notification for new subscribers.
async function subscribeConfirmed(email) {
  const audienceId = process.env.RESEND_AUDIENCE_ID;
  const fromEmail = process.env.RESEND_FROM_EMAIL || 'Parure La Plee <anne@parureapp.com>';
  const emailSubject = 'Welcome to The Season Letter';

  if (!audienceId) {
    console.error('[waitlist] ✗ RESEND_AUDIENCE_ID is not set');
    return { ok: false };
  }

  // ─────────────────────────────────────────────────────────────────
  // Step 1: Add contact to Resend Audience
  // ─────────────────────────────────────────────────────────────────
  let isNewContact = true;

  try {
    const { data, error } = await resend.contacts.create({
      email: email,
      unsubscribed: false,
      audienceId: audienceId,
    });

    if (error) {
      if (error.name === 'validation_error' || error.message?.includes('already exists')) {
        console.log(`[waitlist] ℹ Contact already exists: ${email} — skipping welcome + catch-up`);
        isNewContact = false;
      } else {
        console.error('[waitlist] ✗ Resend contacts.create error:', JSON.stringify(error));
        return { ok: false };
      }
    } else {
      console.log(`[waitlist] ✓ New contact created: ${email} (id: ${data?.id})`);
    }
  } catch (err) {
    console.error('[waitlist] ✗ Resend contacts.create exception:', err.message);
    return { ok: false };
  }

  // ─────────────────────────────────────────────────────────────────
  // Step 2: Welcome + catch-up (NEW subscribers only)
  // ─────────────────────────────────────────────────────────────────
  if (isNewContact) {
    const htmlContent = welcomeEmailHtml || `
      <div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:40px 20px;text-align:center;">
        <h1 style="font-size:28px;color:#1A1A18;">Welcome to The Season Letter ✦</h1>
        <p style="font-size:16px;color:#3A3733;line-height:1.6;">
          Thank you for joining the Parure La Plee waitlist. We'll be in touch soon with updates,
          early access, and everything you need to know before launch.
        </p>
        <p style="font-size:14px;color:#7A7468;margin-top:30px;">— The Parure La Plee Team</p>
      </div>
    `;

    try {
      const { data, error } = await resend.emails.send(
        {
          from: fromEmail,
          to: [email],
          subject: emailSubject,
          html: htmlContent,
        },
        { idempotencyKey: `season-letter-welcome:${email}` }
      );

      if (error) {
        console.error('[waitlist] ✗ Welcome email send error:', JSON.stringify(error));
      } else {
        console.log(`[waitlist] ✓ Welcome email sent to: ${email} (id: ${data?.id})`);
      }
    } catch (err) {
      console.error('[waitlist] ✗ Welcome email send exception:', err.message);
    }

    // Late joiners: backfill any Season Letter issues already sent
    try {
      const catchUp = await sendCatchUpEmails(resend, { email, fromEmail });
      console.log(
        `[waitlist] ✓ Catch-up done for ${email}: sent=[${catchUp.sent.join(',')}] skipped=[${catchUp.skipped.join(',')}]`
      );
    } catch (err) {
      console.error('[waitlist] ✗ Catch-up exception:', err.message);
    }

    // Admin notification
    const adminEmailHtml = `
      <div style="font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;max-width:600px;margin:0 auto;padding:40px 20px;text-align:center;background-color:#FAF8F5;border:1px solid #E9E4DA;border-radius:8px;">
        <div style="font-size:24px;letter-spacing:4px;color:#1A1A18;margin-bottom:20px;font-weight:600;">
          PARURE<br><span style="font-family:Georgia,serif;font-style:italic;font-weight:300;font-size:16px;letter-spacing:2px;color:#B08D57;">La Plee</span>
        </div>
        <h2 style="font-size:20px;color:#3A3733;font-weight:500;">New Confirmed Signup</h2>
        <p style="font-size:16px;color:#5A554C;margin:20px 0;">A new subscriber has confirmed their email and joined the Parure La Plee newsletter:</p>
        <div style="background-color:#E9E4DA;padding:15px 25px;border-radius:4px;display:inline-block;margin:10px 0;">
          <strong style="font-size:18px;color:#1A1A18;">${email}</strong>
        </div>
        <p style="font-size:14px;color:#7A7468;margin-top:30px;">This is an automated notification for Parure La Plee.</p>
      </div>
    `;
    try {
      const toAdmin = process.env.ADMIN_EMAIL || 'parureapp@gmail.com';
      await resend.emails.send({
        from: fromEmail,
        to: toAdmin,
        subject: '[Parure] New Confirmed Signup: ' + email,
        html: adminEmailHtml,
      });
      console.log(`[waitlist] ✓ Admin notification sent to: ${toAdmin}`);
    } catch (err) {
      console.error('[waitlist] ✗ Admin notification send exception:', err.message);
    }
  }

  console.log(`[waitlist] ✓ Signup confirmed for: ${email} (new: ${isNewContact})`);
  return { ok: true, isNew: isNewContact };
}
