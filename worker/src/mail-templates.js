function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function emailFrame(title, badge, preheader, content) {
  const safeTitle = escapeHtml(title);
  const safeBadge = escapeHtml(badge);
  const safePreheader = escapeHtml(preheader);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light only">
<title>${safeTitle}</title>
</head>
<body style="margin:0;padding:0;background-color:#f3f6fa;color:#112f47;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',Arial,sans-serif;-webkit-font-smoothing:antialiased">
<div style="display:none;max-height:0;max-width:0;opacity:0;overflow:hidden;font-size:1px;line-height:1px;color:#f3f6fa;mso-hide:all">${safePreheader}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f3f6fa;width:100%">
  <tr>
    <td align="center" style="padding:32px 16px">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:520px;width:100%;background-color:#ffffff;border:1px solid #d9e4ef;border-radius:16px;overflow:hidden">
        <tr>
          <td style="height:4px;background-color:#0b6198;font-size:0;line-height:0">&nbsp;</td>
        </tr>
        <tr>
          <td style="padding:24px 32px 20px;border-bottom:1px solid #edf2f7">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
              <tr>
                <td style="vertical-align:middle">
                  <span style="font-size:18px;font-weight:800;letter-spacing:-0.02em;color:#0b6198">BotGo</span>
                </td>
                <td align="right" style="vertical-align:middle">
                  <span style="display:inline-block;padding:4px 10px;border-radius:999px;background-color:#eaf3fc;color:#0b6198;font-size:12px;font-weight:600;line-height:1.2">${safeBadge}</span>
                </td>
              </tr>
            </table>
            <h1 style="margin:14px 0 0;font-size:22px;line-height:1.35;font-weight:700;color:#112f47">${safeTitle}</h1>
          </td>
        </tr>
        <tr>
          <td style="padding:26px 32px 28px;font-size:15px;line-height:1.7;color:#2c4960">${content}</td>
        </tr>
        <tr>
          <td style="padding:16px 32px 22px;background-color:#f8fbfe;border-top:1px solid #edf2f7;font-size:12px;line-height:1.6;color:#6c8294">
            BotGo · <a href="https://botgo.win" style="color:#0b6198;text-decoration:none">botgo.win</a> · 此邮件由系统自动发送，请勿直接回复。
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}

export function verificationMessage(code) {
  if (!/^\d{6}$/.test(code)) throw new Error('Invalid verification code');
  return {
    subject: `BotGo 验证码：${code}`,
    text: '你的 BotGo 验证码：' + code + '\n10 分钟内有效，请勿转发。若非本人操作，可忽略此邮件。',
    html: emailFrame(
      '邮箱验证码',
      '安全验证',
      `你的 BotGo 验证码是 ${code}，10 分钟内有效。`,
      `<p style="margin:0 0 18px;color:#385970">请将下方 6 位验证码填入 BotGo 页面以完成登录或验证：</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 18px">
  <tr>
    <td align="center" style="background-color:#f2f7fc;border:1px solid #cce0f4;border-radius:12px;padding:20px 16px">
      <div style="font-family:Consolas,'SFMono-Regular',Menlo,Monaco,monospace;font-size:34px;line-height:1.2;font-weight:700;letter-spacing:8px;padding-left:8px;color:#0a4d78;font-variant-numeric:tabular-nums">${code}</div>
      <div style="margin:10px 0 0;font-size:12px;line-height:1.4;color:#57748b">10 分钟内有效 · 仅限本次使用</div>
    </td>
  </tr>
</table>
<p style="margin:0;padding-top:14px;border-top:1px solid #edf2f7;font-size:13px;line-height:1.65;color:#5f788c">为了您的账号安全，请勿将验证码转发或透露给他人。如非本人操作，可安全忽略此邮件。</p>`
    ),
  };
}

export function shopAlertMessage(title, status, time) {
  const subject = 'BotGo 商城故障提醒';
  const action = '请打开商城检查商品、订单或上游服务状态。';
  const url = 'https://botgo.win/shop';
  const safeTitle = escapeHtml(title);
  const safeStatus = escapeHtml(status);
  const safeTime = escapeHtml(time);
  return {
    subject,
    text: [subject, title, '状态码：' + status, '发生时间：' + time, action, url].join('\n'),
    html: emailFrame(
      '商城故障提醒',
      '系统告警',
      `${title}（状态码 ${status}）`,
      `<p style="margin:0 0 16px;font-size:17px;line-height:1.5;font-weight:700;color:#112f47">${safeTitle}</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 18px;background-color:#f4f8fc;border:1px solid #d5e5f4;border-radius:12px">
  <tr>
    <td style="padding:12px 16px 6px;font-size:13px;color:#5f788c;width:88px;vertical-align:top">状态码</td>
    <td style="padding:12px 16px 6px;font-size:13px;font-weight:600;color:#112f47;font-family:Consolas,monospace">${safeStatus}</td>
  </tr>
  <tr>
    <td style="padding:6px 16px 12px;font-size:13px;color:#5f788c;width:88px;vertical-align:top">发生时间</td>
    <td style="padding:6px 16px 12px;font-size:13px;font-weight:600;color:#112f47">${safeTime}</td>
  </tr>
</table>
<p style="margin:0 0 18px;color:#385970">${action}</p>
<table role="presentation" cellspacing="0" cellpadding="0" border="0">
  <tr>
    <td align="center" style="border-radius:9px;background-color:#0b6198">
      <a href="${url}" style="display:inline-block;padding:11px 20px;font-size:14px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:9px">打开 BotGo 商城</a>
    </td>
  </tr>
</table>`
    ),
  };
}
