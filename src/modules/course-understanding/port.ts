import type { CoursePackage } from "../../contracts/index.js";
import type {
  InvocationOptions,
  LogicalSourceInput,
  ModuleResult,
} from "../shared.js";

export interface BuildCoursePackageRequest {
  courseId: string;
  sources: LogicalSourceInput[];
  processingProfileRef?: string;
  previousPackage?: CoursePackage;
}

export interface CourseUnderstandingPort {
  buildCoursePackage(
    request: BuildCoursePackageRequest,
    options?: InvocationOptions,
  ): Promise<ModuleResult<CoursePackage>>;
}
