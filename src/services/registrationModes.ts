/**
 * mode 1 self_registration — تسجيل ذاتي + اشتراكات (الافتراضي)
 * mode 2 teacher_registration — سنتر: إضافة يدوية + دخول بالكود + فتح كل الكورسات
 * mode 3 hybrid — تسجيل ذاتي + أدوات السنتر بدون فتح الكورسات تلقائياً
 */
export type RegistrationMode =
  | 'self_registration'
  | 'teacher_registration'
  | 'hybrid';

export function parseRegistrationMode(raw: unknown): RegistrationMode {
  if (raw === 'teacher_registration' || raw === 'hybrid' || raw === 'self_registration') {
    return raw;
  }
  if (raw === 'center' || raw === 'center_code') return 'teacher_registration';
  return 'self_registration';
}

export function allowsSelfRegistration(mode: RegistrationMode): boolean {
  return mode === 'self_registration' || mode === 'hybrid';
}

/** دخول برقم الطالب فقط بدون كلمة مرور */
export function allowsCodeOnlyLogin(mode: RegistrationMode): boolean {
  return mode === 'teacher_registration';
}

/** إظهار/قبول رقم الطالب كمعرّف دخول */
export function allowsStudentCodeLogin(mode: RegistrationMode): boolean {
  return mode === 'teacher_registration' || mode === 'hybrid';
}

/** فتح كل كورسات منصة المدرس تلقائياً للطلاب */
export function opensAllCoursesAutomatically(mode: RegistrationMode): boolean {
  return mode === 'teacher_registration';
}
