import './style.css';
import { createPractice } from './practice/index';
import { createOffline } from './offline/index';
import { installLogCapture, recordLog, APP_VERSION } from './log/index';
import { mountUi } from './ui/index';

installLogCapture();
recordLog('应用启动', { version: APP_VERSION });
const offline = createOffline();
const practice = createPractice(offline);
mountUi(document.querySelector<HTMLElement>('#app')!, practice);
practice.initialize();
offline.initialize();
