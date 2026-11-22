import { render } from 'preact';
import '../theme.css';
import './dashboard.css';
import { initTheme } from '../theme';
import { App } from './App';

initTheme();
render(<App />, document.getElementById('app')!);
