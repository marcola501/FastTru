/**
 * Role-Based Access Control (RBAC) + Subscription Gating enforcement
 * for Authenticated Owner vs. Public Read-Only Client (RNF02 / RF13 / RNF07).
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
  MANAGE_BILLING: 'manageBilling',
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
  ACTIONS.MANAGE_BILLING,
]);

export function canPerform(role, action, context = {}) {
  const subscriptionAllowed = context.subscriptionActive !== false;

  if (role === ROLES.OWNER) {
    if (action === ACTIONS.MANAGE_BILLING) {
      return true;
    }
    if (!subscriptionAllowed) {
      return false;
    }
    if (action === ACTIONS.JOIN_QUEUE) {
      return context.isOpen !== false;
    }
    return OWNER_ONLY_ACTIONS.has(action);
  }

  if (role === ROLES.CLIENT) {
    if (action === ACTIONS.JOIN_QUEUE) {
      return subscriptionAllowed && context.isOpen === true;
    }
    return false;
  }

  return false;
}

export function assertPermission(role, action, context = {}) {
  if (!canPerform(role, action, context)) {
    if (context.subscriptionActive === false && action !== ACTIONS.MANAGE_BILLING) {
      if (role === ROLES.OWNER) {
        throw new Error(
          'Assinatura inativa ou cancelada. Ative seu plano na seção Assinatura para liberar o painel.'
        );
      }
      throw new Error('Esta barbearia está com a fila online temporariamente indisponível.');
    }

    if (action === ACTIONS.JOIN_QUEUE && context.isOpen === false) {
      throw new Error('A fila está fechada no momento e não aceita novas entradas.');
    }

    throw new Error('Ação administrativa restrita ao proprietário autenticado da barbearia.');
  }
}
