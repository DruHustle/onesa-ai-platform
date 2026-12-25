import { german } from './locale.ts';

// Fixed Onesa pages for account care. They open in the browser and never receive a token.
export const SECURITY = 'https://portal.onesa.eu/account/security';
export const DELETE_ACCOUNT = 'https://portal.onesa.eu/account/delete';
export const privacyURL = (de: boolean) => `https://onesa.eu/${de ? 'de' : 'en'}/privacy`;
export const PRIVACY = privacyURL(german);
