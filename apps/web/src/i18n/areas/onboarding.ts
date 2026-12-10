/**
 * Onboarding copy: creating the first (or another) organization.
 * Spanish first (the source of truth, see ../es.ts); English is typed
 * against it so the two cannot drift apart.
 */

export const onboardingEs = {
  'onboarding.meta.title': 'Crear su organización · TuGPT',
  'onboarding.eyebrow': 'Bienvenido a TuGPT',
  'onboarding.title': 'Cree su organización',
  'onboarding.lead': 'Su organización es donde vive su trabajo: los chats, los archivos y las conexiones se guardan por separado para cada organización. Usted será su propietario.',
  'onboarding.name': 'Nombre de la organización',
  'onboarding.namePlaceholder': 'Mi empresa',
  'onboarding.slug': 'Dirección corta',
  'onboarding.preview': 'Vista previa',
  'onboarding.slugHint': 'Solo letras minúsculas, números y guiones; entre 3 y 63 caracteres. Se usa en la dirección de su organización y no se puede cambiar después.',
  'onboarding.create': 'Crear organización',
  'onboarding.creating': 'Creando…',
  'onboarding.error.name': 'Escriba el nombre de su organización (120 caracteres como máximo).',
  'onboarding.error.slugFormat': 'La dirección corta no tiene un formato válido. Use solo letras minúsculas, números y guiones, y que empiece y termine con una letra o un número.',
  'onboarding.error.slugTaken': 'Esa dirección corta ya está en uso. Pruebe con otra.',
  'onboarding.error.generic': 'No se pudo crear la organización. No se ha creado nada; inténtelo de nuevo.',
} as const;

export const onboardingEn: Record<keyof typeof onboardingEs, string> = {
  'onboarding.meta.title': 'Create your organization · TuGPT',
  'onboarding.eyebrow': 'Welcome to TuGPT',
  'onboarding.title': 'Create your organization',
  'onboarding.lead': 'Your organization is where your work lives: chats, files and connections are kept separate for each organization. You will be its owner.',
  'onboarding.name': 'Organization name',
  'onboarding.namePlaceholder': 'My company',
  'onboarding.slug': 'Short address',
  'onboarding.preview': 'Preview',
  'onboarding.slugHint': 'Lowercase letters, numbers and hyphens only; between 3 and 63 characters. It is used in your organization address and cannot be changed later.',
  'onboarding.create': 'Create organization',
  'onboarding.creating': 'Creating…',
  'onboarding.error.name': 'Enter your organization name (120 characters at most).',
  'onboarding.error.slugFormat': 'That short address is not in a valid format. Use only lowercase letters, numbers and hyphens, starting and ending with a letter or a number.',
  'onboarding.error.slugTaken': 'That short address is already in use. Try another one.',
  'onboarding.error.generic': 'The organization could not be created. Nothing was created; please try again.',
};
