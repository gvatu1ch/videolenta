export function privacyPolicyHtml() {
  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Политика конфиденциальности — МяуТап</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; background: #101010; color: #f3f3f3; font: 16px/1.55 Manrope, "Segoe UI", sans-serif; }
    main { max-width: 720px; margin: 0 auto; padding: 48px 20px 72px; }
    h1 { font-size: 32px; letter-spacing: -0.03em; margin: 0 0 8px; }
    h2 { font-size: 20px; margin: 32px 0 8px; }
    p, li { color: #d0d0d0; }
    a { color: #fff; }
    .en { color: #8d8d8d; }
  </style>
</head>
<body>
  <main>
    <h1>Политика конфиденциальности</h1>
    <p>МяуТап (MeowTap) 1.3.1</p>
    <p class="en">Privacy policy for MeowTap.</p>

    <h2>Какие данные мы храним</h2>
    <p>Вход выполняется через Google. Мы храним идентификатор Google, адрес электронной почты, имя, ссылку на аватар Google, никнейм и видео, которые вы сами загружаете. Почта нужна, чтобы показать привязанный аккаунт. Письма с кодами МяуТап не отправляет.</p>
    <p class="en">You sign in with Google. We store your Google identifier, email address, name, Google avatar URL, nickname, and the videos you upload. The email is shown as the linked account. MeowTap does not send confirmation codes.</p>
    <ul>
      <li>Google — идентификатор, почта, имя и ссылка на аватар, которые отдаёт Google при входе.</li>
      <li>Никнейм и имя — то, что видно в ленте и в профиле. Ник можно сменить.</li>
      <li>Загруженные видео — ролики, название, дата и превью.</li>
      <li>Настройки плеера — автовоспроизведение, звук и повтор, если вы их сохранили.</li>
    </ul>

    <h2>Как используется почта</h2>
    <p>Адрес электронной почты приходит от Google и хранится только как признак связанного аккаунта. Мы не делаем рассылок, не продаём адрес и не передаём его третьим лицам для рекламы или спама.</p>
    <p class="en">Your email comes from Google and is stored only to show the linked account. We do not send newsletters or spam, and we do not sell or share the address with third parties for marketing.</p>

    <h2>Сессия</h2>
    <p>После входа приложение получает сессию на 30 дней. Её можно завершить кнопкой «Выйти из аккаунта».</p>
    <p class="en">After sign-in the app keeps a session for 30 days. You can end it with the sign-out button.</p>

    <h2>Контакты</h2>
    <p>По вопросам этих данных напишите владельцу приложения МяуТап.</p>
    <p class="en">For privacy questions, contact the MeowTap owner.</p>
  </main>
</body>
</html>`;
}
