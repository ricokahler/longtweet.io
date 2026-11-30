import { render } from 'preact';
import { App } from './app';
import './styles/tokens.css';
import './styles/base.css';
import './styles/controls.css';
import './styles/app.css';
// The post page's prose rules, scoped under .prose (see vite.config.ts).
import 'virtual:prose.css';

const root = document.getElementById('app');
if (root) render(<App />, root);
