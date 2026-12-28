import { html, type SafeHtml } from '@nestjs/mail';

/**
 * Every email is drawn as a Tavaro ticket: the news on the maroon face, then the tear line, then the details on the
 * white stub. Tables and inline styles, because that is what mail apps agree on.
 *
 * It is 680px wide on laptops and tablets, with two columns that drop under each other on phones. Outlook on Windows
 * knows neither max-width nor inline-block, so the `mso` comments give it real tables.
 */
const MAROON = '#671c33';
const INK = '#2b2622'; // the face of a ticket that no longer counts
const PAGE = '#f6f2ea';
const DISPLAY = "'Avenir Next', 'Gill Sans', 'Trebuchet MS', Arial, sans-serif";
const SANS = "'Helvetica Neue', Helvetica, Arial, sans-serif";
const CONTACT = { phone: '+91 998 998 3029', tel: 'tel:+919989983029', email: 'exp@tavaro.in' };

export const LOGO_CID = 'logo@tavaro.mail';

export type Face = {
  title: string;
  /** What the inbox shows after the subject. */
  preview: string;
  event?: { title: string; startsAt: Date; /** The last day, when it is on for several. */ endsOn?: Date; place: string };
  /** The tickets no longer work. */
  off?: boolean;
};

export function layout(face: Face, stub: SafeHtml): SafeHtml {
  const colour = face.off ? INK : MAROON;
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only">
<meta name="supported-color-schemes" content="light only">
<title>${face.title}</title>
<style>
  @media (max-width: 703px) {
    .col { max-width: 100% !important; }
    .value { text-align: right !important; }
    .when { padding-top: 26px !important; }
    .date { float: none !important; }
    .kind, .code { padding: 0 !important; text-align: center !important; }
    .kind, .code, .code img { margin-left: auto !important; margin-right: auto !important; }
  }
  @media (max-width: 480px) {
    .pad { padding-left: 24px !important; padding-right: 24px !important; }
    .title { font-size: 28px !important; }
    .outer { padding: 0 0 24px !important; }
  }
</style>
</head>
<body style="margin: 0; padding: 0; background: ${PAGE}; -webkit-text-size-adjust: 100%;">
<div style="display: none; max-height: 0; overflow: hidden; color: ${PAGE};">${face.preview}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${PAGE}" style="background: ${PAGE};">
<tr><td class="outer" align="center" style="padding: 32px 12px;">
<!--[if mso]><table role="presentation" width="680" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 680px; text-align: left;">
<tr><td bgcolor="${colour}" style="padding: 0; background: ${tear(colour)}; border-radius: 2px 2px 0 0;">
<div class="pad" style="padding: 36px 44px 34px;">
  <img src="cid:${LOGO_CID}" alt="Tavaro" width="104" height="68" style="display: block; width: 104px; height: 68px; border: 0; color: #d4a362; font: 600 22px ${DISPLAY};">
  ${face.event ? columns(headline(face.title, face.event.title), date(face.event)) : headline(face.title, '')}
</div>
<div style="height: 10px; margin: 0 17px; border-top: 2px dashed #d4a362; font-size: 0; line-height: 0;">&nbsp;</div>
</td></tr>
<tr><td class="pad" bgcolor="#ffffff" style="padding: 20px 44px 40px; background: #ffffff; border-radius: 0 0 2px 2px; color: #1d1512; font: 400 16px/1.6 ${SANS};">
  ${stub}
</td></tr>
<tr><td class="pad" style="padding: 24px 44px 0; color: #5d5348; font: 400 14px/1.6 ${SANS};">
  Need help? Call <a href="${CONTACT.tel}" style="color: ${MAROON};">${CONTACT.phone}</a> or write to <a href="mailto:${CONTACT.email}" style="color: ${MAROON};">${CONTACT.email}</a>.
</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>`;
}

/** Side by side when there is room for both (592px), else the right one goes under the left. */
function columns(left: SafeHtml, right: SafeHtml): SafeHtml {
  return html`<div style="font-size: 0;">
  <!--[if mso]><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td width="352" valign="bottom"><![endif]-->
  <div class="col" style="display: inline-block; width: 100%; max-width: 352px; vertical-align: bottom;">${left}</div><!--[if mso]></td><td width="240" valign="bottom"><![endif]--><div class="col" style="display: inline-block; width: 100%; max-width: 240px; vertical-align: bottom;">${right}</div>
  <!--[if mso]></td></tr></table><![endif]-->
  </div>`;
}

function headline(title: string, event: string): SafeHtml {
  return html`<h1 class="title" style="margin: 30px 0 0; color: #f7f2e7; font: 600 34px/1.15 ${DISPLAY}; word-break: break-word;">${title}</h1>
  ${event ? html`<p style="margin: 8px 0 0; color: #e6cf9e; font: 400 18px/1.4 ${SANS}; word-break: break-word;">${event}</p>` : html``}`;
}

/** The date as the dashboard and tickets show it: a big day, then the rest. */
function date(event: NonNullable<Face['event']>): SafeHtml {
  const part = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', ...options }).format(event.startsAt);
  const last = event.endsOn && new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'long', year: 'numeric' }).format(event.endsOn);
  return html`<table class="date" role="presentation" align="right" cellpadding="0" cellspacing="0" border="0">
  <tr>
    <td class="when" valign="middle" style="padding: 0 16px 0 0; color: #d4a362; font: 600 58px/1 ${DISPLAY};">${part({ day: 'numeric' })}</td>
    <td class="when" valign="middle" style="padding: 0; color: #f7f2e7; font: 400 15px/1.5 ${SANS};">
      <strong style="font: 600 18px/1.4 ${DISPLAY};">${part({ month: 'long', year: 'numeric' })}</strong><br>
      ${part({ weekday: 'long' })}, ${part({ hour: 'numeric', minute: '2-digit', hour12: true }).toLowerCase()}<br>
      ${last ? html`until ${last}<br>` : html``}
      ${event.place}
    </td>
  </tr>
  </table>`;
}

/** The tear line, 11px up from the bottom: white below it and a notch at each side. One background, so no seams. */
function tear(colour: string): string {
  const notch = (x: string, side: string) =>
    `radial-gradient(circle at ${x} 50%, ${PAGE} 10.5px, transparent 11px) ${side} bottom / 11px 22px no-repeat`;
  return `${notch('0', 'left')}, ${notch('100%', 'right')}, linear-gradient(to top, #ffffff 11px, ${colour} 11px)`;
}

export function para(content: SafeHtml | string): SafeHtml {
  return html`<p style="margin: 16px 0 0;">${content}</p>`;
}

export function facts(rows: [name: string, value: string][]): SafeHtml {
  return html`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top: 24px; border-top: 1px solid #d9c9a8;">
  ${rows.map(
    ([name, value]) => html`<tr>
    <td width="130" valign="top" style="width: 130px; padding: 11px 16px 11px 0; border-bottom: 1px solid #d9c9a8; color: #5d5348; font: 400 15px/1.5 ${SANS};">${name}</td>
    <td class="value" valign="top" style="padding: 11px 0; border-bottom: 1px solid #d9c9a8; font: 600 15px/1.5 ${SANS}; word-break: break-word;">${value}</td>
  </tr>`,
  )}
  </table>`;
}

export function button(text: string, href: string): SafeHtml {
  return html`<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top: 28px;">
  <tr><td bgcolor="${MAROON}" style="background: ${MAROON}; border-radius: 2px;">
    <a href="${href}" style="display: inline-block; padding: 15px 30px; color: #f7f2e7; font: 600 16px/1.2 ${SANS}; text-decoration: none;">${text}</a>
  </td></tr>
  </table>`;
}

/** One ticket for the gate. The codes sit well apart, so a scanner never sees two at once. */
export function ticket(input: { name: string; count: string; cid: string; code: string }): SafeHtml {
  const kind = html`<div class="kind" style="padding: 0 24px 96px 0; color: #1d1512; font: 400 15px/1.6 ${SANS};">
    <strong style="font: 600 22px/1.3 ${DISPLAY}; word-break: break-word;">${input.name}</strong>
    ${input.count ? html`<br><span style="color: #5d5348;">${input.count}</span>` : html``}
  </div>`;
  return html`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top: 28px; border-top: 2px dashed #d9c9a8;">
  <tr><td style="padding: 26px 0 20px;">
    ${
      input.cid
        ? columns(
            kind,
            html`<div class="code" style="text-align: center; font: 600 14px/1.5 ${SANS}; letter-spacing: 0.05em;">
      <img src="cid:${input.cid}" alt="QR code for ${input.name} ${input.count}" width="232" height="232" style="display: block; width: 232px; height: 232px; margin: 0 auto; border: 0;">
      ${input.code}
    </div>`,
          )
        : html`${kind}${para(`We couldn't show this ticket's QR code. Call us on ${CONTACT.phone} with your booking reference.`)}`
    }
  </td></tr>
  </table>`;
}
