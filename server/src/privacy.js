export function privacyPolicyHtml() {
  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Политика конфиденциальности — МяуТап</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; background: #000; color: #f5f5f5; font: 16px/1.55 "Segoe UI", sans-serif; }
    main { max-width: 720px; margin: 0 auto; padding: 48px 20px 72px; }
    h1 { font-size: 32px; letter-spacing: -0.03em; margin: 0 0 8px; }
    h2 { font-size: 20px; margin: 32px 0 8px; }
    p, li { color: #d0d0d0; }
    a { color: #fff; }
    .en { color: #9a9a9a; }
  </style>
</head>
<body>
  <main>
    <h1>Политика конфиденциальности</h1>
    <p>МяуТап (MeowTap)</p>
    <p class="en">Privacy policy for MeowTap.</p>

    <h2>Какие данные мы храним</h2>
    <p>Мы храним адрес электронной почты, никнейм и видео, которые вы сами загружаете. Почта нужна, чтобы отправить одноразовый код подтверждения при регистрации и при входе.</p>
    <p class="en">We store your email address, nickname, and the videos you upload. The email address is used to send a one-time confirmation code when you register and when you sign in.</p>
    <ul>
      <li>Email — только для кода подтверждения регистрации и входа.</li>
      <li>Никнейм — имя, которое видно в ленте и в профиле.</li>
      <li>Загруженные видео — ролики, название, дата и превью.</li>
    </ul>

    <h2>Как используется почта</h2>
    <p>Адрес электронной почты используется только для транзакционных кодов подтверждения. Мы не делаем рассылок, не продаём адрес и не передаём его третьим лицам для рекламы или спама. Письмо с кодом уходит с почтового ящика, настроенного на сервере, через Gmail (SMTP). Если Gmail не задан, письмо может доставить Resend — только чтобы код дошёл до вас, и ни для чего другого.</p>
    <p class="en">Your email is used only for transactional confirmation codes. We do not send newsletters or spam, and we do not sell or share the address with third parties for marketing. The code is sent from the mailbox configured on the server through Gmail (SMTP). If Gmail is not configured, Resend may deliver it, and only so the code can reach you.</p>

    <h2>Срок кода</h2>
    <p>Код действует 10 минут и принимается один раз. После этого он становится недействительным.</p>
    <p class="en">A code works for 10 minutes and can be used once.</p>

    <h2>Контакты</h2>
    <p>По вопросам этих данных напишите на адрес, с которого приходит код подтверждения.</p>
    <p class="en">For privacy questions, use the address that sends the confirmation code.</p>
  </main>
</body>
</html>`;
}
