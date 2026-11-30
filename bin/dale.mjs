#!/usr/bin/env node

import { dispatch, mirrorChildSignal } from './dispatcher.mjs';

const result = await dispatch(process.argv.slice(2));
if (result.signal) mirrorChildSignal(result.signal);
else process.exitCode = result.exitCode;
