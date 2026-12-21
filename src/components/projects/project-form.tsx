"use client";

import { callAction } from "@/lib/call-action";
import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { SingleSelect } from "@/components/forms/combobox";
import { Field, FormSection } from "@/components/forms/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { PRIORITY_LABELS, PROJECT_STATUS_LABELS } from "@/lib/format";
import { applyActionResult } from "@/lib/forms";
import { addressLine, canDeliver, type PartyAddress } from "@/modules/parties/addresses";
import { createProjectAction, updateProjectAction } from "@/modules/projects/actions";
import { projectInputSchema, type ProjectData, type ProjectInput } from "@/modules/projects/validation";

/**
 * Project form. People are not added to a project here — work reaches people through tasks assigned per
 * project. managerId / memberIds stay in the form values untouched, so editing keeps any existing ones.
 */
export type ProjectClientOpt = { id: string; name: string; addresses?: PartyAddress[] };

export function ProjectForm({ projectId, code, defaults, clients = [] }: { projectId?: string; code?: string; defaults?: Partial<ProjectInput>; clients?: ProjectClientOpt[] }) {
  const router = useRouter();
  // Picking a saved address only fills the site address text; the project keeps the text, not the address id.
  const [addressId, setAddressId] = useState<string | null>(null);
  const form = useForm<ProjectInput, unknown, ProjectData>({
    resolver: zodResolver(projectInputSchema),
    defaultValues: {
      name: "",
      siteAddress: "",
      description: "",
      startDate: "",
      expectedCompletionDate: "",
      priority: "MEDIUM",
      status: "PLANNING",
      managerId: null,
      clientId: null,
      memberIds: [],
      ...defaults,
    },
  });
  const { errors, isSubmitting } = form.formState;
  const clientId = useWatch({ control: form.control, name: "clientId" }) ?? null;
  const sites = (clients.find((c) => c.id === clientId)?.addresses ?? []).filter((a) => a.status === "ACTIVE" && canDeliver(a));

  async function onSubmit(values: ProjectData) {
    const res = projectId ? await callAction(updateProjectAction, projectId, values) : await callAction(createProjectAction, values);
    if (!applyActionResult(res, form.setError, projectId ? "Project updated" : "Project created")) return;
    router.push(`/projects/${res.data.id}`);
  }

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4" noValidate>
      <FormSection title="Site details" description="The site / project as it will appear across the system.">
        <Field id="name" label="Site / project name" required error={errors.name?.message} className="sm:col-span-2">
          <Input id="name" aria-invalid={!!errors.name} {...form.register("name")} />
        </Field>
        <Field id="code" label="Project code" help={code ? undefined : "Generated automatically when the project is saved."}>
          <Input id="code" value={code ?? "Auto-generated"} disabled readOnly />
        </Field>
        <div className="hidden sm:block" />
        {clients.length > 0 && (
          <>
            <Field id="clientId" label="Client" error={errors.clientId?.message} help="Optional. The client this site is for. Their saved delivery addresses can fill the site address.">
              <SingleSelect
                id="clientId"
                options={clients.map((c) => ({ value: c.id, label: c.name }))}
                value={clientId}
                onChange={(v) => {
                  form.setValue("clientId", v ?? null, { shouldDirty: true });
                  setAddressId(null);
                }}
                placeholder="Select client"
                invalid={!!errors.clientId}
              />
            </Field>
            <Field id="siteAddressBook" label="Client's saved address" help={clientId && !sites.length ? "This client has no delivery address yet. Type the site address below." : undefined}>
              <SingleSelect
                id="siteAddressBook"
                options={sites.map((a) => ({ value: a.id, label: a.label, hint: [a.city, a.pincode].filter(Boolean).join(" ") || undefined }))}
                value={addressId}
                disabled={!clientId || !sites.length}
                onChange={(v) => {
                  setAddressId(v);
                  const a = sites.find((x) => x.id === v);
                  if (a) form.setValue("siteAddress", [a.name, addressLine(a)].filter(Boolean).join(", "), { shouldDirty: true, shouldValidate: true });
                }}
                placeholder={clientId ? "Select a saved address" : "Select the client first"}
              />
            </Field>
          </>
        )}
        <Field id="siteAddress" label="Site address" required error={errors.siteAddress?.message} className="sm:col-span-2">
          <Textarea id="siteAddress" rows={2} aria-invalid={!!errors.siteAddress} {...form.register("siteAddress")} />
        </Field>
        <Field id="description" label="Project description" required error={errors.description?.message} className="sm:col-span-2">
          <Textarea id="description" rows={4} aria-invalid={!!errors.description} {...form.register("description")} />
        </Field>
      </FormSection>

      <FormSection title="Schedule & status">
        <Field id="startDate" label="Start date" error={errors.startDate?.message}>
          <Input id="startDate" type="date" aria-invalid={!!errors.startDate} {...form.register("startDate")} />
        </Field>
        <Field id="expectedCompletionDate" label="Expected completion" error={errors.expectedCompletionDate?.message}>
          <Input id="expectedCompletionDate" type="date" aria-invalid={!!errors.expectedCompletionDate} {...form.register("expectedCompletionDate")} />
        </Field>
        <Field id="priority" label="Priority" required error={errors.priority?.message}>
          <Controller
            control={form.control}
            name="priority"
            render={({ field }) => (
              <Select value={field.value} onValueChange={field.onChange}>
                <SelectTrigger id="priority" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(PRIORITY_LABELS).map(([v, l]) => (
                    <SelectItem key={v} value={v}>
                      {l}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          />
        </Field>
        <Field id="status" label="Status" required error={errors.status?.message}>
          <Controller
            control={form.control}
            name="status"
            render={({ field }) => (
              <Select value={field.value} onValueChange={field.onChange}>
                <SelectTrigger id="status" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(PROJECT_STATUS_LABELS).map(([v, l]) => (
                    <SelectItem key={v} value={v}>
                      {l}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          />
        </Field>
      </FormSection>

      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={() => router.back()}>
          Cancel
        </Button>
        <Button type="submit" disabled={isSubmitting}>
          {isSubmitting && <Loader2 className="animate-spin" />}
          {projectId ? "Save changes" : "Create project"}
        </Button>
      </div>
    </form>
  );
}
