import { ownedPromiseAll } from "../_core/runtimeLifecycle";
import { z } from "zod";
import { router, officeProcedure } from "../_core/trpc";
import { getDb } from "../db";
import { eq, like, or, and } from "drizzle-orm";
import {
  customerOrgs,
  sites,
  jobs,
  workOrders,
  approvedWork,
  invoices,
  serviceAgreements,
  inventoryItems,
  devices,
  reports,
  deficiencies,
  customerContacts,
} from "../../drizzle/schema";

const PER_GROUP = 5;

export const globalSearchRouter = router({
  search: officeProcedure
    .input(z.object({ q: z.string().min(2).max(100) }))
    .query(async ({ ctx, input }) => {
      const { q } = input;
      const companyId = ctx.user.companyId;
      const db = await getDb();
      if (!db) return { customers: [], sites: [], jobs: [], workOrders: [], approvedWork: [], invoices: [], agreements: [], inventory: [], devices: [], reports: [], deficiencies: [], contacts: [] };
      const pat = `%${q}%`;

      const [
        customerResults,
        siteResults,
        jobResults,
        workOrderResults,
        approvedWorkResults,
        invoiceResults,
        agreementResults,
        inventoryResults,
        deviceResults,
        reportResults,
        deficiencyResults,
        contactResults,
      ] = await ownedPromiseAll([
        db
          .select({
            id: customerOrgs.id,
            name: customerOrgs.name,
            contactName: customerOrgs.contactName,
            contactEmail: customerOrgs.contactEmail,
          })
          .from(customerOrgs)
          .where(
            and(
              eq(customerOrgs.companyId, companyId as any),
              or(
                like(customerOrgs.name, pat),
                like(customerOrgs.contactName, pat),
                like(customerOrgs.contactEmail, pat),
              ),
            ) as any,
          )
          .limit(PER_GROUP),

        db
          .select({
            id: sites.id,
            name: sites.name,
            address: sites.address,
            city: sites.city,
            fileNumber: sites.fileNumber,
          })
          .from(sites)
          .where(
            and(
              eq(sites.companyId, companyId as any),
              or(
                like(sites.name, pat),
                like(sites.address, pat),
                like(sites.city, pat),
                like(sites.fileNumber, pat),
                like(sites.contactName, pat),
                like(sites.buildingId, pat),
              ),
            ) as any,
          )
          .limit(PER_GROUP),

        db
          .select({
            id: jobs.id,
            jobNumber: jobs.jobNumber,
            title: jobs.title,
            status: jobs.status,
          })
          .from(jobs)
          .where(
            and(
              eq(jobs.companyId, companyId as any),
              or(
                like(jobs.jobNumber, pat),
                like(jobs.title, pat),
                like(jobs.description, pat),
                like(jobs.notes, pat),
              ),
            ) as any,
          )
          .limit(PER_GROUP),

        db
          .select({
            id: workOrders.id,
            workOrderNumber: workOrders.workOrderNumber,
            title: workOrders.title,
            status: workOrders.status,
          })
          .from(workOrders)
          .where(
            and(
              eq(workOrders.companyId, companyId as any),
              or(
                like(workOrders.workOrderNumber, pat),
                like(workOrders.title, pat),
                like(workOrders.officeNotes, pat),
              ),
            ) as any,
          )
          .limit(PER_GROUP),

        db
          .select({
            id: approvedWork.id,
            approvedScope: approvedWork.approvedScope,
            approvedByName: approvedWork.approvedByName,
            status: approvedWork.status,
          })
          .from(approvedWork)
          .where(
            and(
              eq(approvedWork.companyId, companyId as any),
              or(
                like(approvedWork.approvedScope, pat),
                like(approvedWork.approvedByName, pat),
                like(approvedWork.officeNotes, pat),
              ),
            ) as any,
          )
          .limit(PER_GROUP),

        db
          .select({
            id: invoices.id,
            invoiceNumber: invoices.invoiceNumber,
            billToName: invoices.billToName,
            billToEmail: invoices.billToEmail,
            status: invoices.status,
          })
          .from(invoices)
          .where(
            and(
              eq(invoices.companyId, companyId as any),
              or(
                like(invoices.invoiceNumber, pat),
                like(invoices.billToName, pat),
                like(invoices.billToEmail, pat),
              ),
            ) as any,
          )
          .limit(PER_GROUP),

        db
          .select({
            id: serviceAgreements.id,
            agreementNumber: serviceAgreements.agreementNumber,
            name: serviceAgreements.name,
            status: serviceAgreements.status,
          })
          .from(serviceAgreements)
          .where(
            and(
              eq(serviceAgreements.companyId, companyId as any),
              or(
                like(serviceAgreements.agreementNumber, pat),
                like(serviceAgreements.name, pat),
                like(serviceAgreements.internalNotes, pat),
              ),
            ) as any,
          )
          .limit(PER_GROUP),

        db
          .select({
            id: inventoryItems.id,
            sku: inventoryItems.sku,
            name: inventoryItems.name,
            category: inventoryItems.category,
          })
          .from(inventoryItems)
          .where(
            and(
              eq(inventoryItems.companyId, companyId as any),
              eq(inventoryItems.isActive, true),
              or(
                like(inventoryItems.sku, pat),
                like(inventoryItems.name, pat),
                like(inventoryItems.description, pat),
                like(inventoryItems.supplierPartNumber, pat),
              ),
            ) as any,
          )
          .limit(PER_GROUP),

        db
          .select({
            id: devices.id,
            label: devices.label,
            deviceType: devices.deviceType,
            model: devices.model,
            serialNumber: devices.serialNumber,
            barcode: devices.barcode,
          })
          .from(devices)
          .where(
            and(
              eq(devices.companyId, companyId as any),
              eq(devices.isActive, true),
              or(
                like(devices.label, pat),
                like(devices.barcode, pat),
                like(devices.serialNumber, pat),
                like(devices.deviceType, pat),
                like(devices.model, pat),
                like(devices.location, pat),
              ),
            ) as any,
          )
          .limit(PER_GROUP),

        db
          .select({
            id: reports.id,
            reportNumber: reports.reportNumber,
            title: reports.title,
            jobId: reports.jobId,
          })
          .from(reports)
          .innerJoin(jobs, eq(reports.jobId, jobs.id))
          .where(
            and(
              eq(jobs.companyId, companyId as any),
              or(like(reports.reportNumber, pat), like(reports.title, pat)),
            ) as any,
          )
          .limit(PER_GROUP),

        db
          .select({
            id: deficiencies.id,
            title: deficiencies.title,
            status: deficiencies.status,
            jobId: deficiencies.jobId,
          })
          .from(deficiencies)
          .innerJoin(jobs, eq(deficiencies.jobId, jobs.id))
          .where(
            and(
              eq(jobs.companyId, companyId as any),
              or(
                like(deficiencies.title, pat),
                like(deficiencies.description, pat),
                like(deficiencies.observedIssue, pat),
                like(deficiencies.correctiveAction, pat),
              ),
            ) as any,
          )
          .limit(PER_GROUP),

        db
          .select({
            id: customerContacts.id,
            name: customerContacts.name,
            email: customerContacts.email,
            phone: customerContacts.phone,
            role: customerContacts.role,
            customerOrgId: customerContacts.customerOrgId,
            siteId: customerContacts.siteId,
          })
          .from(customerContacts)
          .where(
            and(
              eq(customerContacts.companyId, companyId as any),
              eq(customerContacts.isActive, 1),
              or(
                like(customerContacts.name, pat),
                like(customerContacts.email, pat),
                like(customerContacts.phone, pat),
                like(customerContacts.mobile, pat),
                like(customerContacts.companyName, pat),
              ),
            ) as any,
          )
          .limit(PER_GROUP),
      ]);

      return {
        customers: customerResults,
        sites: siteResults,
        jobs: jobResults,
        workOrders: workOrderResults,
        approvedWork: approvedWorkResults,
        invoices: invoiceResults,
        agreements: agreementResults,
        inventory: inventoryResults,
        devices: deviceResults,
        reports: reportResults,
        deficiencies: deficiencyResults,
        contacts: contactResults,
      };
    }),
});
