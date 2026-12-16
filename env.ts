/**
 * The environment variables this module uses, shown on the `/environment` page.
 * Set `secret: true` for a value that must never be shown.
 */
const env = [
  {
    key: 'KB_SYSTEM_USER',
    description: 'Email address of the user that knowledge base workflows run as.',
    defaultValue: 'kb@reactory.net',
  },
  {
    key: 'KB_SYSTEM_PARTNER',
    description: 'Client key of the application that knowledge base workflows run under.',
    defaultValue: 'reactory',
  },
  {
    key: 'KB_SYSTEM_DOCS_NAME',
    description: 'Name of the knowledge base that holds the system documentation.',
    defaultValue: 'System Documentation',
  },
  {
    key: 'KB_SYSTEM_DOCS_AUTO_CREATE',
    description: 'Set to false to stop the system documentation knowledge base being created when it is missing.',
    defaultValue: 'true',
  },
  {
    key: 'KB_DOCS_MAX_FILE_SIZE',
    description: 'Largest documentation file to collect, in bytes.',
    defaultValue: '5242880',
  },
  {
    key: 'REACTORY_SERVER',
    description: 'Root folder of the Reactory server project. Uses the process working directory when not set.',
  },
  {
    key: 'GOOGLE_AI_STUDIO_MODEL_ID',
    description: 'Gemini model the AI agents use.',
    defaultValue: 'gemini-2.5-pro',
  },
];

export default env;
