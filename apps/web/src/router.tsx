import { lazy } from 'react';
import { createBrowserRouter, Navigate } from 'react-router';
import { AppShell } from './components/AppShell';
import { AuthPage } from './features/auth/AuthPage';
import { RequireAuth } from './features/auth/RequireAuth';

/**
 * Route-level code splitting. The editor and run view pull in React Flow, the biggest dependency by far;
 * a visitor on the sign-in page shouldn't download it. Each lazy page becomes its own chunk, fetched the
 * first time the route is visited (and cached by the browser after that). Sign-in stays in the main
 * bundle: it is the first screen most people see.
 */
const page = <K extends string>(load: () => Promise<Record<K, React.ComponentType<any>>>, name: K) =>
  lazy(() => load().then((m) => ({ default: m[name] })));

const WorkflowsPage = page(() => import('./features/workflows/WorkflowsPage'), 'WorkflowsPage');
const WorkflowPage = page(() => import('./features/editor/WorkflowPage'), 'WorkflowPage');
const RunPage = page(() => import('./features/runs/RunPage'), 'RunPage');
const CredentialsPage = page(() => import('./features/credentials/CredentialsPage'), 'CredentialsPage');

export const router = createBrowserRouter([
  { path: '/sign-in', element: <AuthPage mode="sign-in" /> },
  { path: '/sign-up', element: <AuthPage mode="sign-up" /> },
  {
    element: <RequireAuth />,
    children: [
      {
        element: <AppShell />,
        children: [
          { index: true, element: <Navigate to="/workflows" replace /> },
          { path: '/workflows', element: <WorkflowsPage /> },
          { path: '/workflows/:workflowId', element: <WorkflowPage /> },
          { path: '/workflows/:workflowId/runs', element: <WorkflowPage tab="runs" /> },
          { path: '/workflows/:workflowId/triggers', element: <WorkflowPage tab="triggers" /> },
          { path: '/credentials', element: <CredentialsPage /> },
          { path: '/runs/:runId', element: <RunPage /> },
        ],
      },
    ],
  },
  { path: '*', element: <Navigate to="/workflows" replace /> },
]);
