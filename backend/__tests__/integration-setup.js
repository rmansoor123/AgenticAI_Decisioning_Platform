/**
 * Integration setup — real stack only. Loads the repo .env and forces the
 * production LLM configuration used across this project.
 */
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import path from 'path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
dotenv.config({ path: path.join(root, '.env') });

process.env.USE_LLM = 'true';
process.env.LLM_PROVIDER = 'openai';
process.env.LLM_MODEL = 'gpt-4o-mini';
process.env.SAFETY_ENABLED = 'true';
process.env.SAFETY_TRAJECTORY_MONITOR = process.env.SAFETY_TRAJECTORY_MONITOR_IT || 'false';   // phase d1: only phase-d1.integration.js turns the live monitor on (TRAJ_TEST_ rows)

if (process.env.DB_BACKEND !== 'postgres') {
  throw new Error('Integration tests require DB_BACKEND=postgres in .env');
}
if (!process.env.OPENAI_API_KEY) {
  throw new Error('Integration tests require OPENAI_API_KEY in .env');
}
