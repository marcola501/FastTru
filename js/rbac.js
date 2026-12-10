/**
 * Role-Based Access Control (RBAC) enforcement for Owner vs. Public Client (RNF02).
 */

export const ROLES = Object.freeze({
  OWNER: 'owner',
  CLIENT: 'client',
});

export const ACTIONS = Object.freeze({
  UPDATE_SHOP: 'updateShop',
  TOGGLE_QUEUE: 'toggleQueue',
  MANAGE_SERVICES: 'manageServices',
  MANAGE_PRODUCTS: 'manageProducts',
  CALL_CUSTOMER: 'callCustomer',
  COMPLETE_CUSTOMER: 'completeCustomer',
  REMOVE_CUSTOMER: 'removeCustomer',
  JOIN_QUEUE: 'joinQueue',
});

const OWNER_ONLY_ACTIONS = new Set([
  ACTIONS.UPDATE_SHOP,
  ACTIONS.TOGGLE_QUEUE,
  ACTIONS.MANAGE_SERVICES,
  ACTIONS.MANAGE_PRODUCTS,
  ACTIONS.CALL_CUSTOMER,
  ACTIONS.COMPLETE_CUSTOMER,
  ACTIONS.REMOVE_CUSTOMER,
]);

export function canPerform(role, action, context = {}) {
  if (role === ROLES.OWNER) {
    if (action === ACTIONS.JOIN_QUEUE) {
      return context.isOpen !== false;
    }
    return OWNER_ONLY_ACTIONS.has(action);
  }

  if (role === ROLES.CLIENT) {
    if (action === ACTIONS.JOIN_QUEUE) {
      return context.isOpen === true;
    }
    return false;
  }

  return false;
}

export function assertPermission(role, action, context = {}) {
  if (!canPerform(role, action, context)) {
    if (action === ACTIONS.JOIN_QUEUE && context.isOpen === false) {
      throw new Error('A fila está fechada no momento e não aceita novas entradas.');
    }
    throw new Error('Ação administrativa bloqueada no modo Página do Cliente (somente leitura).');
  }
}
