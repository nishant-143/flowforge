import { Navigate, Outlet, useLocation } from 'react-router';
import { useSession } from './use-session';

/** Layout route: renders its children only for a signed-in user; otherwise sends them to sign in and back. */
export function RequireAuth() {
  const status = useSession((s) => s.status);
  const location = useLocation();
  if (status === 'signed-out') return <Navigate to="/sign-in" replace state={{ from: location.pathname + location.search }} />;
  return <Outlet />;
}
