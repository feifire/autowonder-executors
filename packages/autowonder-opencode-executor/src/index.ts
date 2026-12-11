#!/usr/bin/env node
import { startExecutor } from '#executor/main.js';
import { adapter } from './adapter.js';

startExecutor(adapter);
