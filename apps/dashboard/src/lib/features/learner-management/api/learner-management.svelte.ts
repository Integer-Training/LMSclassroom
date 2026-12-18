import { classroomio } from '$lib/utils/services/api';
import { BaseApi } from '$lib/utils/services/api/base.svelte';
import { snackbar } from '$features/ui/snackbar/store';
import { errorText } from '$lib/utils/services/api/error-message';

// Admin Learner-management (PearlLMS). Org-wide roster + KPIs, learner creation (reveals a temp password),
// "Send login" (regenerates + reveals a new temp password), and suspend/reactivate. All endpoints are
// Admin-only (the API enforces it). Reads mirror the announcements client — `this.execute` + a singleton.

export interface LearnerMgmtRow {
  memberId: number;
  userId: string;
  name: string | null;
  email: string | null;
  status: 'ACTIVE' | 'DEACTIVATED';
  activity: 'active' | 'inactive' | 'created' | 'suspended';
  tutorName: string | null;
  /** All allocated tutors, oldest first (tutorName = the first). */
  tutors: { tutorId: string; name: string | null }[];
  courses: { courseId: string; title: string }[];
  courseCount: number;
  timeSpentSeconds: number;
  lastLogin: string | null;
}

export interface LearnerManagement {
  kpis: { total: number; active: number; inactive: number; created: number; suspended: number };
  rows: LearnerMgmtRow[];
}

export interface ManagementOptions {
  courses: { courseId: string; title: string | null; teamTutorIds?: string[] }[];
  tutors: { id: string; name: string | null; email: string | null }[];
  /** Server WELCOME_EMAIL_MODE: 'off' hides the Resend welcome email action. */
  welcomeEmailMode?: 'off' | 'manual' | 'auto';
}

export interface CreateLearnerInput {
  firstName: string;
  lastName: string;
  email: string;
  courseId?: string;
  tutorId?: string;
  enrolments?: { courseId: string; tutorId: string }[];
  /** Tickbox: send the welcome email now. Omit to use the server default. */
  sendWelcomeEmail?: boolean;
  /** Optional UK mobile (any accepted format); the server normalises it to +447…. */
  mobile?: string;
}

export interface RevealedCredentials {
  name: string;
  password: string;
  /** Welcome email outcome for a newly created learner ('skipped' when the mode is not auto). */
  welcomeEmail?: 'sent' | 'skipped' | 'failed';
  welcomeEmailReason?: string;
  /** Whether the welcome text was requested: 'included' (mobile on file) or 'no_phone'. */
  welcomeSms?: 'included' | 'no_phone';
  /** Last 3 digits of the mobile the text went to. */
  welcomeSmsEnding?: string;
}

class LearnerManagementApi extends BaseApi {
  data = $state<LearnerManagement | null>(null);
  options = $state<ManagementOptions>({ courses: [], tutors: [], welcomeEmailMode: 'off' });
  busyMemberId = $state<number | null>(null);
  revealed = $state<RevealedCredentials | null>(null);
  creating = $state(false);

  async load() {
    return this.execute<typeof classroomio.organization.management.learners.$get>({
      requestFn: () => classroomio.organization.management.learners.$get(),
      logContext: 'loading learners',
      onSuccess: (result) => {
        this.data = result.data as LearnerManagement;
      }
    });
  }

  async loadOptions() {
    return this.execute<typeof classroomio.organization.management.options.$get>({
      requestFn: () => classroomio.organization.management.options.$get(),
      logContext: 'loading options',
      onSuccess: (result) => {
        this.options = result.data as ManagementOptions;
      }
    });
  }

  async createLearner(input: CreateLearnerInput) {
    this.creating = true;
    try {
      return await this.execute<typeof classroomio.organization.management.learners.$post>({
        requestFn: () => classroomio.organization.management.learners.$post({ json: input }),
        logContext: 'creating learner',
        onSuccess: (result) => {
          const data = result.data as {
            userId: string;
            name: string;
            temporaryPassword: string;
            welcomeEmail?: {
              status: 'sent' | 'skipped' | 'failed';
              reason?: string;
              sms?: 'included' | 'no_phone';
              smsEnding?: string;
            };
          };
          this.revealed = {
            name: data.name,
            password: data.temporaryPassword,
            welcomeEmail: data.welcomeEmail?.status,
            welcomeEmailReason: data.welcomeEmail?.reason,
            welcomeSms: data.welcomeEmail?.sms,
            welcomeSmsEnding: data.welcomeEmail?.smsEnding
          };
          this.load();
        },
        onError: (result) => {
          snackbar.error(errorText(result));
        }
      });
    } finally {
      this.creating = false;
    }
  }

  async sendLogin(memberId: number) {
    this.busyMemberId = memberId;
    const rowName = this.data?.rows.find((r) => r.memberId === memberId)?.name ?? 'Learner';
    try {
      return await this.execute<
        (typeof classroomio.organization.management.members)[':memberId']['reset-password']['$post']
      >({
        requestFn: () =>
          classroomio.organization.management.members[':memberId']['reset-password'].$post({
            param: { memberId: String(memberId) }
          }),
        logContext: 'sending login',
        onSuccess: (result) => {
          const data = result.data as { userId: string; temporaryPassword: string };
          this.revealed = { name: rowName, password: data.temporaryPassword };
        },
        onError: (result) => {
          snackbar.error(errorText(result));
        }
      });
    } finally {
      this.busyMemberId = null;
    }
  }

  /** Resend the welcome email (fresh one-time set-password link; the previous link stops working). */
  async sendWelcomeEmail(memberId: number) {
    this.busyMemberId = memberId;
    try {
      const res = await classroomio.organization.management.learners[':memberId']['welcome-email'].$post({
        param: { memberId: String(memberId) }
      });
      if (res.ok) {
        const body = (await res.json().catch(() => null)) as {
          data?: { sms?: 'included' | 'no_phone'; smsEnding?: string };
        } | null;
        const sms = body?.data?.sms;
        snackbar.success(
          sms === 'included' && body?.data?.smsEnding
            ? `Welcome email sent · text to mobile ending ${body.data.smsEnding}`
            : sms === 'no_phone'
              ? 'Welcome email sent · no mobile on file, so no text'
              : 'Welcome email sent'
        );
        return true;
      }
      snackbar.error('The welcome email could not be sent. Please try again shortly.');
      return false;
    } catch (e) {
      // The api client throws on non-2xx: surface the API's message for the expected cases (mode off 409, cooldown 429,
      // suspended 409); anything else (502 = the engine did not accept it) gets the generic line.
      const status = (e as { status?: number } | null)?.status;
      const apiMessage = status === 409 || status === 429 ? errorText(e) : '';
      snackbar.error(apiMessage || 'The welcome email could not be sent. Please try again shortly.');
      return false;
    } finally {
      this.busyMemberId = null;
    }
  }

  async setStatus(memberId: number, status: 'ACTIVE' | 'DEACTIVATED') {
    this.busyMemberId = memberId;
    try {
      return await this.execute<(typeof classroomio.organization.users)[':memberId']['status']['$put']>({
        requestFn: () =>
          classroomio.organization.users[':memberId'].status.$put({
            param: { memberId: String(memberId) },
            json: { status }
          }),
        logContext: 'changing learner status',
        onSuccess: () => {
          snackbar.success(status === 'DEACTIVATED' ? 'Learner suspended' : 'Learner reactivated');
          this.load();
        },
        onError: (result) => {
          snackbar.error(errorText(result));
        }
      });
    } finally {
      this.busyMemberId = null;
    }
  }

  /** Load one learner's courses + tutors for the Manage courses dialog. Errors are returned, not toasted. */
  async getLearnerCourses(memberId: number): Promise<ApiOutcome<LearnerCoursesView>> {
    let out: ApiOutcome<LearnerCoursesView> = { ok: false, message: errorText(null), conflict: false };
    await this.execute<(typeof classroomio.organization.management.learners)[':memberId']['courses']['$get']>({
      requestFn: () =>
        classroomio.organization.management.learners[':memberId'].courses.$get({
          param: { memberId: String(memberId) }
        }),
      logContext: 'loading learner courses',
      onSuccess: (result) => {
        out = { ok: true, data: result.data as LearnerCoursesView };
      },
      onError: (result) => {
        out = { ok: false, message: errorText(result), conflict: false };
      }
    });
    return out;
  }

  /** Save the full desired course list (declarative). A stale version comes back as conflict=true. */
  async setLearnerCourses(
    memberId: number,
    version: string,
    courses: { courseId: string; tutorId: string }[]
  ): Promise<ApiOutcome<LearnerCoursesView>> {
    let out: ApiOutcome<LearnerCoursesView> = { ok: false, message: errorText(null), conflict: false };
    await this.execute<(typeof classroomio.organization.management.learners)[':memberId']['courses']['$put']>({
      requestFn: () =>
        classroomio.organization.management.learners[':memberId'].courses.$put({
          param: { memberId: String(memberId) },
          json: { version, courses }
        }),
      logContext: 'saving learner courses',
      onSuccess: (result) => {
        out = { ok: true, data: result.data as LearnerCoursesView };
        this.load();
      },
      onError: (result) => {
        const message = errorText(result);
        out = { ok: false, message, conflict: /changed by someone else/i.test(message) };
      }
    });
    return out;
  }

  /** Add an existing active tutor to a course's team (idempotent). Returns the course's fresh team list. */
  async addTutorToCourse(courseId: string, tutorId: string): Promise<ApiOutcome<CourseTutorRef[]>> {
    let out: ApiOutcome<CourseTutorRef[]> = { ok: false, message: errorText(null), conflict: false };
    await this.execute<(typeof classroomio.organization.management.courses)[':courseId']['team']['$post']>({
      requestFn: () =>
        classroomio.organization.management.courses[':courseId'].team.$post({
          param: { courseId },
          json: { tutorId }
        }),
      logContext: 'adding tutor to course',
      onSuccess: (result) => {
        out = { ok: true, data: (result.data as { teamTutors: CourseTutorRef[] }).teamTutors };
      },
      onError: (result) => {
        out = { ok: false, message: errorText(result), conflict: false };
      }
    });
    return out;
  }

  clearRevealed() {
    this.revealed = null;
  }
}

export const learnerManagementApi = new LearnerManagementApi();
