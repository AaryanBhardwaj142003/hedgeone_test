import { Router } from 'express'
import { meRouter } from './me.js'
import { customersRouter } from './customers.js'
import { suppliersRouter } from './suppliers.js'
import { itemsRouter } from './items.js'
import { itemMastersRouter } from './item-masters.js'
import { employeesRouter } from './employees.js'
import { salesOrdersRouter } from './sales-orders.js'
import { workOrdersRouter } from './work-orders.js'
import { materialEntriesRouter } from './material-entries.js'
import { stockEntriesRouter } from './stock-entries.js'
import { bomRouter } from './bom.js'
import { salesInvoicesRouter } from './sales-invoices.js'
import { purchaseRouter } from './purchase.js'
import { paymentsRouter } from './payments.js'
import { paymentEntriesRouter } from './payment-entries.js'
import { generalEntriesRouter } from './general-entries.js'
import { shortagesRouter } from './shortages.js'
import { inventoryRouter } from './inventory.js'
import { productionLinesRouter } from './production-lines.js'
import { planningRouter } from './planning.js'
import { materialIssueRequestsRouter } from './material-issue-requests.js'
import { materialDepositRequestsRouter } from './material-deposit-requests.js'
import { dispatchRouter } from './dispatch.js'
import { invoiceSettingsRouter } from './invoice-settings.js'
import { dispatchSalesInvoicesRouter } from './dispatch-sales-invoices.js'
import { purchaseSettingsRouter } from './purchase-settings.js'
import { debitNotesRouter } from './debit-notes.js'
import { accountsRouter } from './accounts.js'
import { journalEntriesRouter } from './journal-entries.js'
import { creditNotesRouter } from './credit-notes.js'
import { dataImportExportRouter } from './data-import-export.js'
import { assistantRouter } from './assistant.js'
import { analyticsRouter } from './analytics.js'
import { organizationsRouter } from './organizations.js'
import { invitationsRouter } from './invitations.js'
import { platformRouter } from './platform.js'
import { onboardingRouter } from './onboarding.js'
import { permissionsRouter } from './permissions.js'

export const apiRouter = Router()

apiRouter.use('/me', meRouter)
apiRouter.use('/customers', customersRouter)
apiRouter.use('/suppliers', suppliersRouter)
apiRouter.use('/items', itemsRouter)
apiRouter.use('/item-masters', itemMastersRouter)
apiRouter.use('/employees', employeesRouter)
apiRouter.use('/sales-orders', salesOrdersRouter)
apiRouter.use('/work-orders', workOrdersRouter)
apiRouter.use('/material-entries', materialEntriesRouter)
apiRouter.use('/stock-entries', stockEntriesRouter)
apiRouter.use('/bom', bomRouter)
apiRouter.use('/sales-invoices', salesInvoicesRouter)
apiRouter.use('/purchase', purchaseRouter)
apiRouter.use('/payments', paymentsRouter)
apiRouter.use('/payment-entries', paymentEntriesRouter)
apiRouter.use('/general-entries', generalEntriesRouter)
apiRouter.use('/shortages', shortagesRouter)
apiRouter.use('/inventory', inventoryRouter)
apiRouter.use('/production-lines', productionLinesRouter)
apiRouter.use('/planning', planningRouter)
apiRouter.use('/material-issue-requests', materialIssueRequestsRouter)
apiRouter.use('/material-deposit-requests', materialDepositRequestsRouter)
apiRouter.use('/dispatch', dispatchRouter)
apiRouter.use('/invoice-settings', invoiceSettingsRouter)
apiRouter.use('/purchase-settings', purchaseSettingsRouter)
apiRouter.use('/dispatch-sales-invoices', dispatchSalesInvoicesRouter)
apiRouter.use('/debit-notes', debitNotesRouter)
apiRouter.use('/accounts', accountsRouter)
apiRouter.use('/journal-entries', journalEntriesRouter)
apiRouter.use('/credit-notes', creditNotesRouter)
apiRouter.use('/data-import-export', dataImportExportRouter)
apiRouter.use('/assistant', assistantRouter)
apiRouter.use('/organizations', organizationsRouter)
apiRouter.use('/onboarding', onboardingRouter)
apiRouter.use('/invitations', invitationsRouter)
apiRouter.use('/platform', platformRouter)
apiRouter.use('/analytics', analyticsRouter)
apiRouter.use('/permissions', permissionsRouter)
