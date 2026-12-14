// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Accelerate Technology Establishment
import { escapeHtml } from "./http.ts";

export type InlineGif = {
  readonly type: "image/gif";
  readonly disposition: "inline";
  readonly filename: string;
  readonly contentId: string;
  readonly content: Uint8Array;
};

interface Email {
  readonly locale: string;
  readonly subject: string;
  readonly heading: string;
  readonly paragraphs: readonly string[];
  readonly action?: { readonly label: string; readonly href: string };
  readonly note?: string;
  readonly illustration?: InlineGif;
}

/** All fields are plain text. The same content and action go to text-only readers. */
export function emailTemplate({
  locale,
  subject,
  heading,
  paragraphs,
  action,
  note,
  illustration,
}: Email) {
  if (action && !["https:", "http:"].includes(new URL(action.href).protocol)) {
    throw new Error("Email actions require a web URL");
  }
  const rtl = locale === "ar";
  const dir = rtl ? "rtl" : "ltr";
  const align = illustration ? "center" : rtl ? "right" : "left";
  const font = rtl ? "Tahoma,Arial,sans-serif" : "Arial,Helvetica,sans-serif";
  const title = rtl ? font : "Georgia,'Times New Roman',serif";
  const paragraphsHtml = paragraphs
    .map(
      (p) =>
        `<p style="margin:12px 0 0;font:normal ${rtl ? 17 : 16}px/1.65 ${font};color:#5c5146;overflow-wrap:anywhere">${escapeHtml(p).replaceAll("\n", "<br>")}</p>`,
    )
    .join("");
  const text =
    [
      heading,
      ...paragraphs,
      ...(action ? [action.label + ":\n" + action.href] : []),
      ...(note ? [note] : []),
    ].join("\n\n") + "\n";
  const html = `<!doctype html>
<html lang="${escapeHtml(locale)}" dir="${dir}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(subject)}</title>
<style>@media(max-width:520px){.outer{padding:12px 4px!important}.inset{padding:26px 18px!important}.title{font-size:27px!important}}</style></head>
<body style="margin:0;padding:0;background:#f3efe7">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all">${escapeHtml(paragraphs[0] ?? heading)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f3efe7"><tr><td class="outer" align="center" style="padding:36px 14px">
<!--[if mso]><table role="presentation" width="536" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="#fffdf8" style="max-width:536px;border:1px solid #e5dccd;border-radius:20px;background:#fffdf8">
<tr><td class="inset" dir="${dir}" align="${align}" style="padding:34px 38px;color:#2b221c;font-family:${font};text-align:${align}">
<div dir="ltr" style="font:bold 27px/1.2 Georgia,'Times New Roman',serif;letter-spacing:-1.3px;text-align:${align};color:#30251f">DoeDesk</div>
${
  illustration
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:14px 0 0">
<img src="cid:${escapeHtml(illustration.contentId)}" width="398" alt="" style="display:block;width:100%;max-width:398px;height:auto;border:0"></td></tr></table>`
    : ""
}
<h1 class="title" style="font:${rtl ? "bold" : "normal"} 33px/1.25 ${title};letter-spacing:${rtl ? "normal" : "-.65px"};margin:${illustration ? 15 : 30}px 0 0;color:#30251f;overflow-wrap:anywhere">${escapeHtml(heading)}</h1>
${paragraphsHtml}
${
  action
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:${illustration ? "0 auto" : "0"}"><tr><td style="padding-top:24px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="#91471e" align="center" style="border-radius:10px;mso-padding-alt:14px 32px">
<a href="${escapeHtml(action.href)}" style="display:inline-block;padding:14px 32px;border-radius:10px;color:#ffffff;font:bold 16px/22px ${font};text-decoration:none">${escapeHtml(action.label)}</a>
</td></tr></table></td></tr></table>`
    : ""
}
${note ? `<p style="margin:30px 0 0;padding:20px 0 0;border-top:1px solid #e9e0d2;font:normal ${rtl ? 15 : 14}px/1.65 ${font};color:#706559">${escapeHtml(note)}</p>` : ""}
</td></tr></table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>`;
  return { subject, text, html, ...(illustration ? { attachments: [illustration] } : {}) };
}
