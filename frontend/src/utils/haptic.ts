/** A light tap on devices that support it. */
export const haptic = () => {
  if ('vibrate' in navigator) {
    try { navigator.vibrate(8); } catch { /* Haptics are optional. */ }
  }
};
