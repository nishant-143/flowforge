import { WorkflowDefinitionSchema } from '@flowforge/shared';
import { z } from 'zod';

const name = z.string().trim().min(1).max(120);
const description = z.string().trim().max(2000);

export const CreateWorkflowSchema = z.object({
  name,
  description: description.default(''),
  // Optional: the editor creates an empty workflow first, then saves a graph into it.
  definition: WorkflowDefinitionSchema.optional(),
});

export const UpdateWorkflowSchema = z
  .object({ name: name.optional(), description: description.optional(), archived: z.boolean().optional() })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Provide at least one field to update');

export const SaveDefinitionSchema = z.object({ definition: WorkflowDefinitionSchema });

export const ListWorkflowsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(200).optional(),
  search: z.string().trim().max(100).optional(),
  archived: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
});

export type CreateWorkflowInput = z.infer<typeof CreateWorkflowSchema>;
export type UpdateWorkflowInput = z.infer<typeof UpdateWorkflowSchema>;
export type SaveDefinitionInput = z.infer<typeof SaveDefinitionSchema>;
export type ListWorkflowsQuery = z.infer<typeof ListWorkflowsQuerySchema>;
