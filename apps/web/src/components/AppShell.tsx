import { Suspense } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router';
import { signOut } from '../api/endpoints';
import { useSession } from '../features/auth/use-session';
import { queryClient } from '../query-client';

/** The frame: a dark slate rail (the signal box's cabinet) around the panel where the work happens. */
export function AppShell() {
  const user = useSession((s) => s.user);
  const navigate = useNavigate();

  async function handleSignOut() {
    await signOut();
    queryClient.clear(); // the next user of this browser must not see this user's cached data
    navigate('/sign-in');
  }

  return (
    <div className="shell">
      <nav className="rail" aria-label="Main">
        <NavLink to="/workflows" className="rail__mark" aria-label="FlowForge home">
          <Mark />
        </NavLink>
        <NavLink to="/workflows" className="rail__link">
          Workflows
        </NavLink>
        <NavLink to="/credentials" className="rail__link">
          Credentials
        </NavLink>
        <div className="rail__spacer" />
        <div className="rail__user" title={user?.email}>
          {initials(user?.name)}
        </div>
        <button className="rail__link rail__signout" onClick={handleSignOut}>
          Sign out
        </button>
      </nav>
      <main className="shell__main">
        {/* Inside the shell, so the rail stays put while a page's code loads. */}
        <Suspense fallback={<div className="page muted">Loading…</div>}>
          <Outlet />
        </Suspense>
      </main>
    </div>
  );
}

const initials = (name = '') =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join('');

/** Two track sections joining at a lit lamp. */
export function Mark({ size = 32 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <path d="M3 9h10l6 7h10M3 23h10l6-7" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="19" cy="16" r="4" fill="#22a35a" stroke="#1a2529" strokeWidth="1.5" />
    </svg>
  );
}
