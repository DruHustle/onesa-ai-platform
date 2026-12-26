export const palettes = {
  light: { background: '#f7f7fc', panel: '#ffffff', text: '#151a33', muted: '#525d78', border: '#7f87a1', divider: '#e0e2ee', accent: '#4b35b5', onAccent: '#ffffff', danger: '#b32532', soft: '#ece8fc' },
  dark: { background: '#0c1023', panel: '#161c33', text: '#edf0fa', muted: '#b4bcd3', border: '#6f7a99', divider: '#2a3250', accent: '#b9a9ff', onAccent: '#17112e', danger: '#ffb0b5', soft: '#2a2348' },
};
export type Palette = typeof palettes.light;

// The opening keeps its own colours in light and dark appearance, because its artwork is always dark.
export const opening = { ink: '#0f0c2a', accent: '#c4b5fd', onAccent: '#1b1145', text: '#f6f4ff', soft: '#dad5f1' };
