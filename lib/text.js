// Text that came from outside (GitHub answers, files in a product repository) is cleaned before it is
// printed or shown: control, bidirectional and invisible formatting characters become spaces, and the
// result is cut to `max` characters, so a value cannot rewrite a terminal line, fake a CI annotation on a
// new line, or reorder what a reader sees.
export const clean = (s, max = 200) =>
  String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, " ").slice(0, max);
