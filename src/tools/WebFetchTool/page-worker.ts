import {parentPort, workerData} from 'node:worker_threads';
import {readablePage} from './utils.js';

// Only the already downloaded body crosses this boundary. The parent owns all network decisions.
const {html, url} = workerData as {html: string; url: string};
parentPort!.postMessage(readablePage(html, url));
