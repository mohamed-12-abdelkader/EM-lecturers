export type KnowledgeOwnerType = 'admin' | 'teacher';
export type ProcessingStatus = 'pending' | 'processing' | 'completed' | 'failed';

export interface ScientificLesson {
  id: number;
  subject_id: number;
  name: string;
  description: string | null;
  order_num: number;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
  files_count?: number;
  admin_files_count?: number;
  teacher_files_count?: number;
}

export interface ScientificKnowledgeFile {
  id: number;
  subject_id: number;
  lesson_id: number;
  owner_type: KnowledgeOwnerType;
  owner_id: number;
  tenant_teacher_id: number | null;
  file_name: string;
  file_path: string;
  file_size: number | null;
  file_type: string | null;
  content_text: string | null;
  processing_status: ProcessingStatus;
  processing_error: string | null;
  processed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export const OWNER_TYPE_ADMIN = 0;
export const OWNER_TYPE_TEACHER = 1;

export function ownerTypeToInt(ownerType: KnowledgeOwnerType): number {
  return ownerType === 'admin' ? OWNER_TYPE_ADMIN : OWNER_TYPE_TEACHER;
}
