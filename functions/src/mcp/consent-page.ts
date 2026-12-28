/**
 * The server-rendered consent page: sign in with a text code the way the app
 * does, see which client is asking and what it gets, then allow or cancel.
 */
import { FIREBASE_WEB_CONFIG } from './config';

export interface ConsentPageParams {
  clientName: string;
  clientId: string;
  redirectUri: string;
  /** Host of the redirect URI, shown so a look-alike client name is easier to spot. */
  redirectHost: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  /** Whether to show the box that also lets the app send commands. Never ticked for the person. */
  offerControl: boolean;
  resource: string;
  /** Where the page posts the decision. */
  postUrl: string;
  /** Where the page asks whether the signed-in person is a household member. */
  whoUrl: string;
}

export function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** JSON for an inline script: `<` is escaped so a value can never close the script element. */
function js(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

const STYLE = `
  :root { color-scheme: dark; --accent: #C8F135; --bg: #0C0D0F; --surface: #16181B;
    --text: #F3F1EA; --muted: #A3A8B0; --line: #262A2F; --warn: #FFB454; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center;
    justify-content: center; background: var(--bg); color: var(--text);
    font: 16px/1.5 Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto,
      Helvetica, Arial, sans-serif; }
  .card { width: 100%; max-width: 420px; margin: 16px; padding: 28px;
    background: var(--surface); border: 1px solid var(--line); border-radius: 16px; }
  .eyebrow { font-size: 12px; font-weight: 700; letter-spacing: .08em;
    text-transform: uppercase; color: var(--accent); }
  h1 { font-size: 22px; line-height: 1.25; margin: 6px 0 10px; }
  p { margin: 0 0 14px; }
  .muted { color: var(--muted); font-size: 14px; }
  label.field { display: block; font-size: 14px; font-weight: 600; }
  input[type=tel], input[type=text] { width: 100%; margin-top: 6px;
    padding: 12px 14px; font: inherit; color: inherit; background: transparent;
    border: 1px solid var(--line); border-radius: 10px; }
  input.code { letter-spacing: .4em; text-align: center; font-size: 22px; }
  input:focus-visible, button:focus-visible { outline: 2px solid var(--accent);
    outline-offset: 2px; }
  button { width: 100%; margin-top: 10px; padding: 13px 16px; font: inherit;
    font-weight: 700; border-radius: 10px; border: 1px solid transparent; cursor: pointer; }
  button.primary { background: var(--accent); color: #0C0D0F; }
  button.secondary { background: transparent; color: inherit;
    border-color: var(--line); font-weight: 600; }
  button.inline { width: auto; margin: 0 0 0 6px; padding: 4px 10px; font-size: 13px; }
  button:disabled { opacity: .55; cursor: default; }
  .grant { padding: 12px 14px; margin: 10px 0 14px; border: 1px solid var(--line);
    border-radius: 10px; font-size: 15px; }
  .grant ul { margin: 6px 0 0; padding-left: 18px; color: var(--muted); font-size: 14px; }
  .grant.optional label { display: flex; gap: 10px; align-items: flex-start; font-weight: 700; cursor: pointer; }
  .grant.optional input { margin: 4px 0 0; width: 18px; height: 18px; flex: none; accent-color: var(--accent); }
  .grant.optional p { margin: 8px 0 0; color: var(--muted); font-size: 14px; }
  .grant.optional p strong { color: var(--text); }
  .error { margin-top: 12px; color: var(--warn); font-size: 14px; }
  .hidden { display: none !important; }
  .who { font-weight: 700; }
`;

export function renderConsentPage(p: ConsentPageParams): string {
  const name = esc(p.clientName);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>Connect ${name} to Wattwise</title>
<style>${STYLE}</style>
</head>
<body>
<main class="card">
  <div class="eyebrow">Wattwise</div>
  <h1>Connect ${name}</h1>
  <p class="muted">${name} is asking to read this household's Wattwise data.
    It will send you back to <strong>${esc(p.redirectHost)}</strong>.
    Only a household member can allow this.</p>

  <p class="muted" id="checking">Checking if you're signed in…</p>

  <section id="phoneStep" class="hidden">
    <label class="field">Your mobile number
      <input type="tel" id="phone" inputmode="tel" autocomplete="tel" placeholder="(208) 555-0123">
    </label>
    <button class="primary" id="sendCode">Text me a code</button>
  </section>

  <section id="codeStep" class="hidden">
    <label class="field">The 6-digit code we texted
      <input type="text" id="code" class="code" inputmode="numeric"
        autocomplete="one-time-code" maxlength="6" placeholder="······">
    </label>
    <button class="primary" id="confirmCode">Sign in</button>
    <button class="secondary" id="changePhone">Use a different number</button>
  </section>

  <section id="notIn" class="hidden">
    <p><strong>This number is not part of this household.</strong></p>
    <p class="muted">Wattwise is private to one household, so nothing can be
      connected with this number. If that's a mistake, sign in with the number
      you use in the Wattwise app.</p>
    <button class="secondary" id="notInSwitch">Try another number</button>
  </section>

  <form id="consent" class="hidden" method="POST" action="${esc(p.postUrl)}">
    <p>Signed in as <span class="who" id="who"></span>.
      <button type="button" class="secondary inline" id="switch">Switch</button></p>
    <div class="grant"><strong>Read-only access</strong> for ${name} to:
      <ul>
        <li>your vehicles and their latest status</li>
        <li>drive history, including routes and locations</li>
        <li>charging history and costs</li>
        <li>trips and statistics</li>
      </ul>
    </div>
${
      p.offerControl
        ? `    <div class="grant optional">
      <label><input type="checkbox" name="allow_control" id="allow_control" value="1">
        <span>Also allow sending commands</span></label>
      <p>Lets ${name} act on a car when you ask it to: climate, seat and steering
        wheel heat, charging (start, stop, limit, current, charge port), lock,
        flash the lights, honk, vent or close the windows, and Sentry Mode. It can
        wake a sleeping car to do so.</p>
      <p><strong>Never:</strong> it cannot unlock the car, open the trunk, frunk
        or tonneau cover, start the car or drive it.</p>
    </div>
    <p class="muted">Leave the box empty and it can only read: no commands, no
      waking the car, no changes. You can disconnect it at any time from the app
      you connected.</p>`
        : `    <p class="muted">It cannot send commands to a car, wake it, or change
      anything. You can disconnect it at any time from the app you connected.</p>`
    }
    <input type="hidden" name="id_token" id="id_token">
    <input type="hidden" name="client_id" value="${esc(p.clientId)}">
    <input type="hidden" name="redirect_uri" value="${esc(p.redirectUri)}">
    <input type="hidden" name="state" value="${esc(p.state)}">
    <input type="hidden" name="code_challenge" value="${esc(p.codeChallenge)}">
    <input type="hidden" name="code_challenge_method" value="${esc(p.codeChallengeMethod)}">
    <input type="hidden" name="scope" value="${esc(p.scope)}">
    <input type="hidden" name="resource" value="${esc(p.resource)}">
    <input type="hidden" name="decision" id="decision" value="allow">
    <button class="primary" type="submit">Allow</button>
    <button class="secondary" type="button" id="deny">Cancel</button>
  </form>

  <div class="error hidden" id="error" role="alert"></div>
  <div id="recaptcha"></div>
</main>
<script src="https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js"></script>
<script src="https://www.gstatic.com/firebasejs/10.14.1/firebase-auth-compat.js"></script>
<script>
(function () {
  var config = ${js(FIREBASE_WEB_CONFIG)};
  var whoUrl = ${js(p.whoUrl)};
  firebase.initializeApp(config);
  var auth = firebase.auth();
  var $ = function (id) { return document.getElementById(id); };
  var confirmation = null;
  var verifier = null;

  function show(step) {
    ['checking', 'phoneStep', 'codeStep', 'notIn', 'consent'].forEach(function (id) {
      $(id).classList.toggle('hidden', id !== step);
    });
    $('error').classList.add('hidden');
  }
  function fail(message) {
    $('error').textContent = message;
    $('error').classList.remove('hidden');
  }
  // A US number typed any way a person types it, as E.164. US numbers only.
  function e164(raw) {
    var digits = raw.replace(/\\D/g, '');
    if (digits.length === 10) return '+1' + digits;
    if (digits.length === 11 && digits[0] === '1') return '+' + digits;
    return '';
  }

  // Whoever is signed in: ask the server whether they belong to the household.
  function greet(user) {
    user.getIdToken().then(function (token) {
      return fetch(whoUrl, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({id_token: token})
      }).then(function (r) { return r.json(); });
    }).then(function (who) {
      if (who.error) throw new Error(who.error);
      if (!who.member) { show('notIn'); return; }
      var phone = user.phoneNumber || '';
      $('who').textContent = (phone ? 'the number ending ' + phone.slice(-4) : 'a household member') +
        (who.role === 'owner' ? ' (owner)' : '');
      show('consent');
    }).catch(function () {
      show('phoneStep');
      fail('Couldn\\'t check who you are. Try again.');
    });
  }

  auth.onAuthStateChanged(function (user) {
    if (user) greet(user); else show('phoneStep');
  });

  $('sendCode').addEventListener('click', function () {
    var phone = e164($('phone').value);
    if (!phone) { fail('Enter a 10-digit US mobile number.'); return; }
    $('sendCode').disabled = true;
    if (verifier) { try { verifier.clear(); } catch (e) {} }
    $('recaptcha').innerHTML = '<div></div>';
    verifier = new firebase.auth.RecaptchaVerifier($('recaptcha').firstElementChild, {size: 'invisible'});
    auth.signInWithPhoneNumber(phone, verifier).then(function (result) {
      confirmation = result;
      show('codeStep');
      $('code').focus();
    }).catch(function (e) {
      fail(e && e.code === 'auth/too-many-requests' ?
        'Too many tries. Wait a few minutes.' :
        'Couldn\\'t text that number. Check it and try again.');
    }).then(function () { $('sendCode').disabled = false; });
  });

  $('confirmCode').addEventListener('click', function () {
    var code = $('code').value.replace(/\\D/g, '');
    if (code.length !== 6 || !confirmation) { fail('Enter the 6 digits.'); return; }
    $('confirmCode').disabled = true;
    confirmation.confirm(code).catch(function () {
      fail('That code didn\\'t work. Check it and try again.');
    }).then(function () { $('confirmCode').disabled = false; });
  });
  $('code').addEventListener('keydown', function (ev) {
    if (ev.key === 'Enter') $('confirmCode').click();
  });
  $('phone').addEventListener('keydown', function (ev) {
    if (ev.key === 'Enter') $('sendCode').click();
  });

  function toPhone() { show('phoneStep'); }
  function startOver() { auth.signOut().then(toPhone); }
  $('changePhone').addEventListener('click', toPhone);
  $('notInSwitch').addEventListener('click', startOver);
  $('switch').addEventListener('click', startOver);
  $('deny').addEventListener('click', function () {
    $('decision').value = 'deny';
    $('consent').submit();
  });
  $('consent').addEventListener('submit', function (ev) {
    if ($('decision').value === 'deny') return;
    ev.preventDefault();
    if (!auth.currentUser) { show('phoneStep'); return; }
    auth.currentUser.getIdToken(true).then(function (token) {
      $('id_token').value = token;
      $('consent').submit();
    }).catch(function () { fail('Sign in again.'); });
  });
})();
</script>
</body>
</html>`;
}

/** A plain page for an error nobody can fix by trying again. */
export function renderMessagePage(title: string, message: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title><style>${STYLE}</style></head>
<body><main class="card"><div class="eyebrow">Wattwise</div>
<h1>${esc(title)}</h1><p>${esc(message)}</p></main></body></html>`;
}
