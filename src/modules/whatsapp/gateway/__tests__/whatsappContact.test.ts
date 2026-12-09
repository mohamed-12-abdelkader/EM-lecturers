import { describe, expect, it } from 'vitest';
import { resolveOutboundTo, resolveWhatsAppContact } from '../whatsappContact';

describe('resolveWhatsAppContact', () => {
  it('normalizes classic phone JIDs to digits', () => {
    const c = resolveWhatsAppContact('201001234567@c.us');
    expect(c.kind).toBe('phone');
    expect(c.contactKey).toBe('201001234567');
    expect(c.sendTo).toBe('201001234567');
  });

  it('preserves @lid JIDs instead of collapsing to empty', () => {
    const c = resolveWhatsAppContact('123456789012345@lid');
    expect(c.kind).toBe('jid');
    expect(c.contactKey).toBe('123456789012345@lid');
    expect(c.sendTo).toBe('123456789012345@lid');
  });

  it('preserves username handles (no digits) so replies can be delivered', () => {
    const c = resolveWhatsAppContact('student.user_01');
    expect(c.kind).toBe('username');
    expect(c.contactKey).toBe('student.user_01');
    expect(c.sendTo).toBe('student.user_01');
    expect(resolveOutboundTo('student.user_01')).toBe('student.user_01');
  });

  it('does not collapse username to empty string like digits-only normalize did', () => {
    const c = resolveWhatsAppContact('onlyletters');
    expect(c.contactKey).not.toBe('');
    expect(c.sendTo).toBe('onlyletters');
  });
});
