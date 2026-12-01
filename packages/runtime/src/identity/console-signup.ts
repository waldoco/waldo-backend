export const SIGNUP_NAME_MAX = 80;
// The name as the owner typed it, with surrounding and repeated spaces folded; null when it is empty, too long, or carries a
// control character.
export const signupName = (raw: string): string | null => {
  const name = raw.replace(/\s+/g, ' ').trim();
  return name && name.length <= SIGNUP_NAME_MAX && !/[\p{Cc}]/u.test(raw.trim()) ? name : null;
};
