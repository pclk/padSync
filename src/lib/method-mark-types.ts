// The marking scheme and grades of handwritten working (FT-024); src/lib/method-marks.ts checks and computes them.

export interface RubricCriterion {
  id: string;
  /** "M1" method, "A1" accuracy, "B1" independent. */
  code: string;
  marks: number;
  description: string;
  /** Can still be earned after an earlier slip. */
  followThrough?: boolean;
}
export interface GradedStep { stepNumber: number; transcribed: string; status: "correct" | "error" | "missing"; criterionIds: string[]; explanation: string }
export interface QuestionGrade {
  sectionId: string;
  awarded: number;
  maxMarks: number;
  firstErrorStep: number | null;
  criteria: { id: string; code: string; awarded: number; maxMarks: number; reason: string }[];
  steps: GradedStep[];
  summary: string;
  legibilityWarning?: string;
}
