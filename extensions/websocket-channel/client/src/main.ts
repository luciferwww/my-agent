import { createApp } from 'vue';
import 'katex/dist/katex.min.css';

import App from './App.vue';
import { initializeAppearance } from './client/theme';
import './style.css';

initializeAppearance();
createApp(App).mount('#app');
