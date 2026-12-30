import { describe, expect, it } from 'vitest';
import { ActorId } from '../primitives.ts';
import { mcpPersonSubject, mcpSubjectLabel, mcpSubjectPerson } from './mcps.ts';

describe('MCP bearer subjects', () => {
  const ADA = ActorId.parse('act_ada');

  it('name the label of a session token, a session secret and a person who signed in, never the main secret', () => {
    expect(mcpSubjectLabel('secret')).toBeUndefined();
    expect(mcpSubjectLabel(undefined)).toBeUndefined();
    expect(mcpSubjectLabel('token:claude session 4')).toBe('claude session 4');
    expect(mcpSubjectLabel('secret:laptop')).toBe('laptop');
    expect(mcpSubjectLabel(mcpPersonSubject(ADA, 'Claude: desktop'))).toBe('Claude: desktop');
  });

  it('carry the person a sign-in names, and no one for the MCP\'s own bearers', () => {
    const subject = mcpPersonSubject(ADA, 'Claude\nsecond line');
    expect(subject).toBe('person:act_ada:Claude second line');
    expect(mcpSubjectPerson(subject)).toBe(ADA);
    expect(mcpSubjectPerson('token:act_ada')).toBeUndefined();
    expect(mcpSubjectPerson('secret')).toBeUndefined();
    expect(mcpSubjectPerson('person:not an id:x')).toBeUndefined();
    expect(mcpPersonSubject(ADA, 'x'.repeat(500)).length).toBeLessThan(200);
  });
});
