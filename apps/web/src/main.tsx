import '@fontsource-variable/archivo/wdth.css';
import '@fontsource-variable/jetbrains-mono';
import '@xyflow/react/dist/base.css';
import './styles/tokens.css';
import './styles/base.css';
import './styles/lamp.css';
import './styles/shell.css';
import './styles/auth.css';
import './styles/workflows.css';
import './styles/diagram.css';
import './styles/editor.css';
import './styles/run.css';
import './styles/triggers.css';

import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router';
import { restoreSession } from './api/endpoints';
import { queryClient } from './query-client';
import { router } from './router';

// The access token lived in the previous page's memory. Before rendering routes that need it, try to
// mint a new one from the refresh cookie — otherwise every reload would flash the sign-in page.
await restoreSession();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
