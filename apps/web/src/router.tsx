import { createBrowserRouter, Navigate } from 'react-router';
import { AppShell } from './components/AppShell';
import { AuthPage } from './features/auth/AuthPage';
import { RequireAuth } from './features/auth/RequireAuth';
import { WorkflowPage } from './features/editor/WorkflowPage';
import { RunPage } from './features/runs/RunPage';
import { WorkflowsPage } from './features/workflows/WorkflowsPage';
import { CredentialsPage } from './features/credentials/CredentialsPage';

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
