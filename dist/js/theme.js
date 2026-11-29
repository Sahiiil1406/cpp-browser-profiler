const themePreferenceKey = 'stacklab.theme';
const themes = ['system', 'light', 'dark'];

function setAppearance(theme) {
  if (theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

let preferredAppearance = 'system';
try {
  const savedAppearance = localStorage.getItem(themePreferenceKey);
  if (themes.includes(savedAppearance)) preferredAppearance = savedAppearance;
} catch {
  // Storage can be unavailable in private browsing or embedded contexts.
}
setAppearance(preferredAppearance);

document.addEventListener('DOMContentLoaded', () => {
  const appearance = document.getElementById('theme');
  if (!appearance) return;
  appearance.value = preferredAppearance;
  appearance.addEventListener('change', () => {
    setAppearance(appearance.value);
    try { localStorage.setItem(themePreferenceKey, appearance.value); } catch {}
  });
});
