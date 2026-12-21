/**
 * Feature switches.
 *
 * SHOW_TASKS: the task management system is temporarily switched off. Its pages redirect to the dashboard and
 * every menu entry, widget, column and search hit for tasks is hidden. Data and code are kept: set to true to
 * bring it all back.
 */
export const SHOW_TASKS = false;

/**
 * SHOW_DEPARTMENTS: departments are temporarily switched off. /departments redirects to the dashboard, and the menu
 * entry, search hits, member form fields, member column / filter and profile section are hidden. Existing
 * memberships are kept (editing a member keeps them). Set to true to bring it all back.
 */
export const SHOW_DEPARTMENTS = false;
