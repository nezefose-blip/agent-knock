import { readFileSync } from 'node:fs';
import { configure } from '../config.mjs';
export function loadConfig(path) { return configure(JSON.parse(readFileSync(path,'utf8'))); }
