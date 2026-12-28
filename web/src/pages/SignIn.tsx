import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Icon } from '../components/icons';
import { Spinner } from '../components/ui';
import { errorMessage } from '../lib/firebase';
import { useAuth } from '../state/auth';
import { Mark } from './Gate';

const COUNTRIES = [
  { code: '+1', label: 'United States / Canada' },
  { code: '+52', label: 'Mexico' },
  { code: '+44', label: 'United Kingdom' },
  { code: '+61', label: 'Australia' },
  { code: '+49', label: 'Germany' },
  { code: '+33', label: 'France' },
  { code: '+31', label: 'Netherlands' },
  { code: '+47', label: 'Norway' },
];

function formatNational(input: string): string {
  // A pasted or autofilled number often carries the country code. No US area code starts with 1,
  // so a leading 1 is always that code, never part of the number.
  const d = input.replace(/\D/g, '').replace(/^1/, '').slice(0, 10);
  if (d.length <= 3) return d;
  if (d.length <= 6) return `(${d.slice(0, 3)}) ${d.slice(3)}`;
  return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
}

function toE164(country: string, national: string): string | null {
  let digits = national.replace(/\D/g, '');
  if (country === '+1') digits = digits.replace(/^1/, '');
  if (country === '+1' ? digits.length !== 10 : digits.length < 6 || digits.length > 14) return null;
  return country + digits;
}

const STALL_MS = 12_000;
const RESEND_S = 45;

export default function SignIn() {
  const { sendCode, verifyCode } = useAuth();
  const [step, setStep] = useState<'phone' | 'code'>('phone');
  const [country, setCountry] = useState('+1');
  const [national, setNational] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [wait, setWait] = useState(0);
  /** True once the invisible security check has stalled and the visible checkbox is shown. */
  const [check, setCheck] = useState(false);
  const attempt = useRef(0);
  const captcha = useRef<HTMLDivElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const e164 = useMemo(() => toE164(country, national), [country, national]);

  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  useEffect(() => {
    if (step === 'code') codeInput.current?.focus();
  }, [step]);

  const send = async (useVisible = check) => {
    if (!e164 || busy || !captcha.current) return;
    setBusy(true);
    setError('');
    const mine = ++attempt.current;
    try {
      const sending = sendCode(e164, captcha.current, useVisible);
      if (useVisible) {
        await sending;
      } else {
        // The invisible check can hang silently in some mobile browsers. Don't spin forever:
        // after a few seconds, switch to the checkbox the person can complete themselves.
        sending.catch(() => undefined);
        const stalled = await Promise.race([sending.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), STALL_MS))]);
        if (mine !== attempt.current) return;
        if (stalled) {
          setCheck(true);
          await sendCode(e164, captcha.current, true);
        }
      }
      if (mine !== attempt.current) return;
      setCheck(false);
      setCode('');
      setStep('code');
      setWait(RESEND_S);
    } catch (e) {
      if (mine !== attempt.current) return;
      console.error(e);
      setError(errorMessage(e));
    } finally {
      if (mine === attempt.current) setBusy(false);
    }
  };

  const verify = async (value = code) => {
    if (busy || value.length < 6) return;
    setBusy(true);
    setError('');
    try {
      await verifyCode(value);
      // The auth listener takes over from here.
    } catch (e) {
      console.error(e);
      setError(errorMessage(e));
      setBusy(false);
      setCode('');
      codeInput.current?.focus();
    }
  };

  const edit = () => {
    attempt.current++;
    setBusy(false);
    setCheck(false);
    setStep('phone');
    setError('');
    setWait(0);
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void (step === 'phone' ? send() : verify());
  };

  return (
    <div className="auth fade">
      {step === 'phone' ? (
        <>
          <Mark />
          <h1 className="h1" style={{ marginTop: 28 }}>
            Wattwise
          </h1>
          <p className="sub" style={{ marginTop: 10, fontSize: 16, lineHeight: 1.5 }}>
            Sign in with your mobile number. We'll text you a 6-digit code.
          </p>
          <form onSubmit={onSubmit} style={{ marginTop: 28 }} noValidate>
            <label className="label" htmlFor="ph">
              Mobile number
            </label>
            <div className="phone-row">
              <span className="cc">
                <label className="sr-only" htmlFor="cc">
                  Country code
                </label>
                <select
                  id="cc"
                  value={country}
                  onChange={(e) => {
                    setCountry(e.target.value);
                    setNational((n) => (e.target.value === '+1' ? formatNational(n) : n.replace(/\D/g, '')));
                  }}
                >
                  {COUNTRIES.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.code} {c.label}
                    </option>
                  ))}
                </select>
                <span className="cc-face" aria-hidden="true">
                  {country} <Icon name="down" size={14} />
                </span>
              </span>
              <input
                id="ph"
                className="input"
                type="tel"
                inputMode="tel"
                autoComplete={country === '+1' ? 'tel-national' : 'tel'}
                placeholder={country === '+1' ? '(555) 555-0100' : 'Number'}
                value={national}
                onChange={(e) => setNational(country === '+1' ? formatNational(e.target.value) : e.target.value.replace(/[^\d\s-]/g, ''))}
                autoFocus
                aria-describedby={error ? 'signin-err' : undefined}
              />
            </div>
            {error && (
              <p className="err" id="signin-err" role="alert">
                {error}
              </p>
            )}
            <button className="btn primary block" type="submit" disabled={busy || !e164} style={{ marginTop: 20, minHeight: 56 }}>
              {busy ? <Spinner /> : 'Text me a code'}
            </button>
          </form>
        </>
      ) : (
        <>
          <button className="back" type="button" onClick={edit}>
            <Icon name="left" /> Back
          </button>
          <h1 className="h1" style={{ marginTop: 12 }}>
            Check your texts
          </h1>
          <p className="sub" style={{ marginTop: 10, fontSize: 16, lineHeight: 1.5 }}>
            We sent a 6-digit code to{' '}
            <b style={{ color: 'var(--text)', fontWeight: 600 }}>
              {country} {national}
            </b>
            .
          </p>
          <form onSubmit={onSubmit} style={{ marginTop: 28 }} noValidate>
            <label className="label" htmlFor="otp">
              6-digit code
            </label>
            <input
              id="otp"
              ref={codeInput}
              className="input code-input"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]*"
              maxLength={6}
              value={code}
              aria-describedby={error ? 'signin-err' : undefined}
              onChange={(e) => {
                const v = e.target.value.replace(/\D/g, '').slice(0, 6);
                setCode(v);
                if (v.length === 6) void verify(v);
              }}
            />
            {error && (
              <p className="err" id="signin-err" role="alert">
                {error}
              </p>
            )}
            <p className="sub" style={{ marginTop: 14, minHeight: 44, display: 'flex', alignItems: 'center', gap: 6, fontSize: 14 }}>
              Didn't get it?{' '}
              {wait > 0 ? (
                <span>
                  Send again in 0:{String(wait).padStart(2, '0')}
                </span>
              ) : (
                <button className="link" type="button" onClick={() => void send()} disabled={busy}>
                  Send a new code
                </button>
              )}
            </p>
            <button className="btn primary block" type="submit" disabled={busy || code.length < 6} style={{ marginTop: 8, minHeight: 56 }}>
              {busy ? <Spinner /> : 'Verify and continue'}
            </button>
          </form>
        </>
      )}
      {check && (
        <p role="status" style={{ marginTop: 20, fontWeight: 600, lineHeight: 1.4 }}>
          One more step: tick "I'm not a robot" below and we'll text your code.
        </p>
      )}
      <div id="recaptcha" ref={captcha} className={check ? 'shown' : undefined} />
      <p className="sub" style={{ marginTop: 24, fontSize: 12, lineHeight: 1.5 }}>
        Private to one household. Message and data rates may apply. Protected by reCAPTCHA; the Google{' '}
        <a href="https://policies.google.com/privacy" target="_blank" rel="noreferrer" style={{ textDecoration: 'underline' }}>
          Privacy Policy
        </a>{' '}
        and{' '}
        <a href="https://policies.google.com/terms" target="_blank" rel="noreferrer" style={{ textDecoration: 'underline' }}>
          Terms of Service
        </a>{' '}
        apply.
      </p>
    </div>
  );
}
