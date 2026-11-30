import { ErrorBoundary, lazy, LocationProvider, Route, Router, useLocation } from 'preact-iso';
import { APP_ROUTE_PATTERN } from '../shared/routing';
import { PageErrorBoundary } from './components/error-boundary';
import { Layout } from './components/layout';
import { AppProvider } from './lib/context';
import { About } from './pages/about';
import { Callback } from './pages/callback';
import { Home } from './pages/home';
import { NotFound } from './pages/not-found';
import { Posts } from './pages/posts';
import { Privacy } from './pages/privacy';
import { SignIn } from './pages/sign-in';
import { Terms } from './pages/terms';

// The compose page carries the Markdown renderer, so it loads on demand.
const Compose = lazy(() => import('./pages/compose').then((m) => m.Compose));

const Admin = lazy(() => import('./admin/page').then((m) => m.Admin));

function Pages() {
  const { path } = useLocation();
  return (
    // A new page gets a fresh error boundary.
    <PageErrorBoundary key={path}>
      <ErrorBoundary>
        <Router>
          <Route path="/" component={Home} />
          <Route path="/sign-in" component={SignIn} />
          <Route path="/callback" component={Callback} />
          <Route path="/compose" component={Compose} />
          <Route path="/posts" component={Posts} />
          <Route path="/about" component={About} />
          <Route path="/privacy" component={Privacy} />
          <Route path="/terms" component={Terms} />
          <Route path="/admin" component={Admin} />
          <Route path="/admin/enroll" component={Admin} />
          <Route default component={NotFound} />
        </Router>
      </ErrorBoundary>
    </PageErrorBoundary>
  );
}

export function App() {
  return (
    <AppProvider>
      {/* Only app routes are handled in the browser; post links do a full page load. */}
      <LocationProvider scope={APP_ROUTE_PATTERN}>
        <Layout>
          <Pages />
        </Layout>
      </LocationProvider>
    </AppProvider>
  );
}
