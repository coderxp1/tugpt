/** Usage & Costs page: what is counted, what is counted elsewhere, and the period. */
export const usageEs = {
  'usage.metaTitle': 'Uso y costos · TuGPT',
  'usage.partly': 'Disponible en parte',
  'usage.counts': 'Qué cuenta esta página',
  'usage.recorded': 'Se registra aquí',
  'usage.recordedBody': 'Las llamadas a proveedores de IA que TuGPT registra para su organización: chat, agentes, borradores, transcripción e imágenes, con el número de llamadas y los tokens.',
  'usage.untracked': 'Se cuenta en otro lugar',
  'usage.untracked.media': 'Trabajos de generación de medios (imágenes y videos)',
  'usage.untracked.mcp': 'Llamadas a herramientas e integraciones',
  'usage.untrackedNote': 'Estas actividades se registran en sus propias secciones y en el panel de acceso y plan, no en los totales de esta página. Un total de 0 aquí no significa que su equipo no haya usado nada.',
  'usage.window': 'Últimos {days} días: desde el {from} hasta ahora ({to}). El período se mueve con cada carga.',
} as const;

export const usageEn: Record<keyof typeof usageEs, string> = {
  'usage.metaTitle': 'Usage & Costs · TuGPT',
  'usage.partly': 'Partly available',
  'usage.counts': 'What this page counts',
  'usage.recorded': 'Recorded here',
  'usage.recordedBody': 'Calls to AI providers that TuGPT records for your organization: chat, agents, drafts, transcription and images, with the number of calls and the tokens.',
  'usage.untracked': 'Counted elsewhere',
  'usage.untracked.media': 'Media generation jobs (images and videos)',
  'usage.untracked.mcp': 'Tool and integration calls',
  'usage.untrackedNote': 'These activities are recorded in their own sections and in the Access & plan panel, not in this page\u2019s totals. A total of 0 here does not mean your team used nothing.',
  'usage.window': 'Last {days} days: from {from} up to now ({to}). The period moves each time the page loads.',
};
