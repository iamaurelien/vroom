import { matchDeviceLocale } from '../../shared/i18n/locales.ts';

const en = {
  readyTitle: 'Your Vroom is ready',
  readyBody: 'Open it on your phone. This page works until you create your passkey.',
  open: 'Open my Vroom',
  waitTitle: 'Preparing your Vroom',
  waitBody: 'This takes a few seconds.',
  payTitle: 'Waiting for your payment',
  payBody: 'Your bank has not confirmed it yet. Keep this page.',
  soldOutTitle: 'All places are taken',
  soldOutBody: 'You can still install Vroom yourself, for free.',
  closedTitle: 'Not open yet',
  goneTitle: 'This Vroom no longer exists',
  errorTitle: 'Something went wrong',
  errorBody: 'You have not been charged by this page. Please try again in a moment.',
  notFoundTitle: 'Nothing here',
  downTitle: 'Your Vroom is starting',
  downBody: 'This page reloads on its own.',
  install: 'Install it myself',
};
const fr: typeof en = {
  readyTitle: 'Votre Vroom est prêt',
  readyBody: 'Ouvrez-le sur votre téléphone. Cette page marche jusqu’à la création de votre clé d’accès.',
  open: 'Ouvrir mon Vroom',
  waitTitle: 'On prépare votre Vroom',
  waitBody: 'Ça prend quelques secondes.',
  payTitle: 'En attente du paiement',
  payBody: 'Votre banque ne l’a pas encore confirmé. Gardez cette page.',
  soldOutTitle: 'Toutes les places sont prises',
  soldOutBody: 'Vous pouvez toujours installer Vroom vous-même, gratuitement.',
  closedTitle: 'Pas encore ouvert',
  goneTitle: 'Ce Vroom n’existe plus',
  errorTitle: 'Quelque chose n’a pas marché',
  errorBody: 'Cette page ne vous a rien débité. Réessayez dans un instant.',
  notFoundTitle: 'Rien ici',
  downTitle: 'Votre Vroom démarre',
  downBody: 'Cette page se recharge toute seule.',
  install: 'L’installer moi-même',
};

export type PageCopy = typeof en;

export function copyFor(acceptLanguage: string | undefined): PageCopy {
  const languages = (acceptLanguage ?? '').split(',').map((part) => part.split(';')[0]?.trim() ?? '');
  return matchDeviceLocale(languages) === 'fr' ? fr : en;
}

const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";

export function page(
  title: string,
  body = '',
  link?: { href: string; label: string },
  refreshSeconds?: number,
): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
${refreshSeconds ? `<meta http-equiv="refresh" content="${refreshSeconds}">` : ''}
<title>${escapeHtml(title)}</title>
<style>
body { margin: 0; min-height: 100dvh; display: grid; place-content: center; padding: 24px; box-sizing: border-box;
  font: 17px/1.5 system-ui, sans-serif; color: #14211f; background: #fff; text-align: center }
h1 { margin: 0 0 8px; font-size: 28px; line-height: 1.2; font-weight: 640; text-wrap: balance }
p { margin: 0; max-width: 34ch; justify-self: center; color: #55625f; text-wrap: pretty }
a { justify-self: center; margin-top: 28px; padding: 14px 26px; border-radius: 999px; background: #14211f; color: #fff;
  font-weight: 600; text-decoration: none }
a:focus-visible { outline: 3px solid #14211f; outline-offset: 3px }
</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
${body ? `<p>${escapeHtml(body)}</p>` : ''}
${link ? `<a href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a>` : ''}
</body>
</html>
`;
}
