import { describe, expect, it } from 'vitest';
import {
  allowsCodeOnlyLogin,
  allowsSelfRegistration,
  allowsStudentCodeLogin,
  opensAllCoursesAutomatically,
  parseRegistrationMode,
} from '../registrationModes';

describe('registration modes', () => {
  it('parses known modes and aliases', () => {
    expect(parseRegistrationMode('self_registration')).toBe('self_registration');
    expect(parseRegistrationMode('teacher_registration')).toBe('teacher_registration');
    expect(parseRegistrationMode('hybrid')).toBe('hybrid');
    expect(parseRegistrationMode('center')).toBe('teacher_registration');
    expect(parseRegistrationMode('unknown')).toBe('self_registration');
  });

  it('maps capabilities for the three modes', () => {
    expect(allowsSelfRegistration('self_registration')).toBe(true);
    expect(allowsSelfRegistration('hybrid')).toBe(true);
    expect(allowsSelfRegistration('teacher_registration')).toBe(false);

    expect(allowsCodeOnlyLogin('teacher_registration')).toBe(true);
    expect(allowsCodeOnlyLogin('hybrid')).toBe(false);
    expect(allowsCodeOnlyLogin('self_registration')).toBe(false);

    expect(allowsStudentCodeLogin('hybrid')).toBe(true);
    expect(opensAllCoursesAutomatically('teacher_registration')).toBe(true);
    expect(opensAllCoursesAutomatically('hybrid')).toBe(false);
    expect(opensAllCoursesAutomatically('self_registration')).toBe(false);
  });
});
