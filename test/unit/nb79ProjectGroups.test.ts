import path from 'path';
import { describe, expect, it } from 'vitest';
import config from '../vitest.config';

type Project = { test?: { name?: string; include?: string[]; exclude?: string[]; maxWorkers?: number | string; sequence?: { groupOrder?: number } } };

const GATE_FILES = ['integration/mutationBite.test.ts', 'integration/mutationResumeGate.test.ts'];

describe('NB79: one run of every project', () => {
  const projects = ((config as { test?: { projects?: Project[] } }).test?.projects ?? []) as Project[];
  const named = (name: string) => projects.find(p => p.test?.name === name)!;
  const takes = (p: Project, file: string) => (p.test?.include ?? []).some(glob => path.posix.matchesGlob(file, glob))
    && !(p.test?.exclude ?? []).some(glob => path.posix.matchesGlob(file, glob));

  it('has the fast, integration, gate and child projects', () => {
    expect(projects.map(p => p.test?.name).sort()).toEqual(['child', 'fast', 'gate', 'integration']);
  });

  it('gives every project a groupOrder of its own', () => {
    const orders = projects.map(p => p.test?.sequence?.groupOrder);
    expect(orders.every(order => typeof order === 'number'), String(orders)).toBe(true);
    expect(new Set(orders).size).toBe(projects.length);
  });

  it('runs the gate project after integration and before child, one file at a time', () => {
    const order = (name: string) => named(name).test?.sequence?.groupOrder ?? NaN;
    expect(order('fast')).toBeLessThan(order('integration'));
    expect(order('integration')).toBeLessThan(order('gate'));
    expect(order('gate')).toBeLessThan(order('child'));
    expect(named('gate').test?.maxWorkers).toBe(1);
  });

  it('puts the two gate files in the gate project and in no other', () => {
    for (const file of GATE_FILES) expect(projects.filter(p => takes(p, file)).map(p => p.test?.name), file).toEqual(['gate']);
    expect(projects.filter(p => takes(p, 'integration/nb10DeposedDrain.pg.test.ts')).map(p => p.test?.name)).toEqual(['integration']);
  });
});
