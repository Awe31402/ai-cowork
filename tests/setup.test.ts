import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  generateSetupTemplates,
  getInstallTargets,
  installSetupTemplates,
} from '../src/templates/playbook.js';

describe('setup templates & --install', () => {
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cowork-setup-'));
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('generates a Claude /cowork skill with valid frontmatter and safety rules', () => {
    const t = generateSetupTemplates();
    expect(t.claudeCoworkSkill.startsWith('---\nname: cowork\ndescription: ')).toBe(true);
    expect(t.claudeCoworkSkill).toContain('register_agent');
    expect(t.claudeCoworkSkill).toContain('wait_for_message');
    expect(t.claudeCoworkSkill).toContain('run_in_background');
    expect(t.claudeCoworkSkill).toContain('paused: true');
    expect(t.claudeCoworkSkill).toContain('git push');
    expect(t.claudeCoworkSkill).not.toMatch(/"type":\s*"command"/);
    // Escaped backticks must render as real backticks in the output
    expect(t.claudeCoworkSkill).not.toContain('\\`');
  });

  it('installs both skills into the home directory', () => {
    const t = generateSetupTemplates();
    const results = installSetupTemplates(t, { homeDir: home });
    expect(results.map((r) => r.status)).toEqual(['created', 'created']);
    const [claude, agy] = getInstallTargets(t, home);
    expect(claude.path).toBe(path.join(home, '.claude/skills/cowork/SKILL.md'));
    expect(agy.path).toBe(path.join(home, '.gemini/config/skills/ai-cowork/SKILL.md'));
    expect(fs.readFileSync(claude.path, 'utf8')).toBe(t.claudeCoworkSkill);
    expect(fs.readFileSync(agy.path, 'utf8')).toBe(t.antigravitySkill);

    // Re-running is idempotent
    expect(installSetupTemplates(t, { homeDir: home }).map((r) => r.status)).toEqual([
      'unchanged',
      'unchanged',
    ]);
  });

  it('keeps user-modified files unless --force, and backs up when forcing', () => {
    const t = generateSetupTemplates();
    const [claude] = getInstallTargets(t, home);
    fs.mkdirSync(path.dirname(claude.path), { recursive: true });
    fs.writeFileSync(claude.path, 'custom', 'utf8');

    expect(installSetupTemplates(t, { homeDir: home })[0].status).toBe('skipped');
    expect(fs.readFileSync(claude.path, 'utf8')).toBe('custom');

    expect(installSetupTemplates(t, { homeDir: home, force: true })[0].status).toBe('updated');
    expect(fs.readFileSync(claude.path, 'utf8')).toBe(t.claudeCoworkSkill);
    expect(fs.readFileSync(`${claude.path}.bak`, 'utf8')).toBe('custom');
  });

  it('dry run writes nothing', () => {
    const t = generateSetupTemplates();
    const results = installSetupTemplates(t, { homeDir: home, dryRun: true });
    expect(results.map((r) => r.status)).toEqual(['created', 'created']);
    expect(fs.existsSync(path.join(home, '.claude'))).toBe(false);
  });
});
