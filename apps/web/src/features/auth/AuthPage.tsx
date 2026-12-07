import { useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router';
import { ApiError } from '../../api/client';
import { signIn, signUp } from '../../api/endpoints';
import { Mark } from '../../components/AppShell';
import { errorMessage } from '../../components/ErrorNotice';
import { HeroDiagram } from './HeroDiagram';
import { useSession } from './use-session';

type Mode = 'sign-in' | 'sign-up';

export function AuthPage({ mode }: { mode: Mode }) {
  const status = useSession((s) => s.status);
  const navigate = useNavigate();
  const from = (useLocation().state as { from?: string } | null)?.from ?? '/workflows';
  const [pending, setPending] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  if (status === 'signed-in') return <Navigate to={from} replace />;

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const email = String(form.get('email'));
    const password = String(form.get('password'));
    setPending(true);
    setFormError(null);
    setFieldErrors({});
    try {
      if (mode === 'sign-in') await signIn(email, password);
      else await signUp(String(form.get('name')), email, password);
      navigate(from, { replace: true });
    } catch (err) {
      // Validation errors arrive per field ([{ path, message }]); show each next to its input.
      if (err instanceof ApiError && Array.isArray(err.details)) {
        setFieldErrors(Object.fromEntries((err.details as { path: string; message: string }[]).map((d) => [d.path, d.message])));
      } else {
        setFormError(errorMessage(err));
      }
    } finally {
      setPending(false);
    }
  }

  const field = (name: string, label: string, type: string, autoComplete: string, hint?: string) => (
    <div className="field">
      <label className="field__label" htmlFor={name}>
        {label}
      </label>
      <input
        className="input"
        id={name}
        name={name}
        type={type}
        autoComplete={autoComplete}
        required
        aria-invalid={fieldErrors[name] ? true : undefined}
        aria-describedby={fieldErrors[name] ? `${name}-error` : hint ? `${name}-hint` : undefined}
      />
      {fieldErrors[name] ? (
        <span className="field__error" id={`${name}-error`}>
          {fieldErrors[name]}
        </span>
      ) : (
        hint && (
          <span className="field__hint" id={`${name}-hint`}>
            {hint}
          </span>
        )
      )}
    </div>
  );

  return (
    <div className="auth">
      <section className="auth__hero">
        <div className="auth__brand">
          <Mark size={28} />
          <span>FlowForge</span>
        </div>
        <h1 className="auth__headline heading">Workflows you can watch run.</h1>
        <p className="auth__lede">
          Chain API calls, data transforms and log messages into a graph of tasks. FlowForge runs them in order, retries what fails, and
          shows every task as it happens.
        </p>
        <HeroDiagram />
      </section>

      <section className="auth__panel">
        <form className="auth__form" onSubmit={onSubmit} noValidate>
          <h2 className="heading auth__title">{mode === 'sign-in' ? 'Sign in' : 'Create your account'}</h2>
          {formError && (
            <div className="notice notice--error" role="alert">
              {formError}
            </div>
          )}
          {mode === 'sign-up' && field('name', 'Name', 'text', 'name')}
          {field('email', 'Email', 'email', 'email')}
          {field('password', 'Password', 'password', mode === 'sign-in' ? 'current-password' : 'new-password', mode === 'sign-up' ? 'At least 8 characters.' : undefined)}
          <button className="button button--primary auth__submit" disabled={pending}>
            {pending ? (mode === 'sign-in' ? 'Signing in…' : 'Creating account…') : mode === 'sign-in' ? 'Sign in' : 'Create account'}
          </button>
          <p className="auth__switch">
            {mode === 'sign-in' ? (
              <>
                New to FlowForge? <Link to="/sign-up" state={{ from }}>Create an account</Link>
              </>
            ) : (
              <>
                Already have an account? <Link to="/sign-in" state={{ from }}>Sign in</Link>
              </>
            )}
          </p>
        </form>
      </section>
    </div>
  );
}
