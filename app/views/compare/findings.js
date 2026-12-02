import {
  PROBLEM_KEYS,
  PROBLEM_LABELS
} from '../../utils/compare-problem-criteria.js';
import {
  formatCostMedian,
  formatDateSpan,
  formatDuration,
  formatRate
} from './format.js';

/** Quality columns need this many samples before a group is compared on them. */
const QUALITY_SAMPLE_MIN = 5;

/**
 * A group's first-review rate may be compared only when its sample is large
 * enough and holds no inferred verdict (§4.5).
 *
 * @param {any} group
 */
function firstReviewComparable(group) {
  return (
    (group.first_review?.sample ?? 0) >= QUALITY_SAMPLE_MIN &&
    group.first_review?.inferred === 0
  );
}

/** @param {any} group */
function coverageComparable(group) {
  return (group.coverage?.sample ?? 0) >= QUALITY_SAMPLE_MIN;
}

/**
 * Whether two compared samples were judged by different first reviewers
 * (false when either side names none).
 *
 * @param {string[]|undefined} left
 * @param {string[]|undefined} right
 */
function reviewersDiffer(left, right) {
  const a = left || [];
  const b = right || [];
  return (
    a.length > 0 &&
    b.length > 0 &&
    (a.length !== b.length || a.some((name) => !b.includes(name)))
  );
}

/**
 * The "눈여겨볼 차이" sentences, written per task (§3.6).
 *
 * @param {any} model
 * @param {string} group_by
 */
export function comparisonFindings(model, group_by) {
  const summary = model.summary;
  if (!summary) {
    return [];
  }
  const eligible = model.groups
    .filter((/** @type {any} */ group) => group.eligible)
    .sort((/** @type {any} */ a, /** @type {any} */ b) => b.n - a.n);
  /** @type {string[]} */
  const lines = [];
  if (eligible.length >= 2) {
    const [a, b] = eligible;
    const cost_a = a.cost_usd?.mean;
    const cost_b = b.cost_usd?.mean;
    const time_a = a.duration_ms?.mean;
    const time_b = b.duration_ms?.mean;
    const differences = [];
    if (cost_a != null && cost_b != null) {
      differences.push(
        `평균 비용이 ${formatCostMedian(Math.abs(cost_a - cost_b))}${cost_b > 0 ? `(${Math.round((Math.abs(cost_a - cost_b) / cost_b) * 100)}%)` : ''} ${cost_a <= cost_b ? '낮습니다' : '높습니다'}`
      );
    }
    if (time_a != null && time_b != null) {
      differences.push(
        `평균 시간이 ${formatDuration(Math.abs(time_a - time_b))} ${time_a <= time_b ? '짧습니다' : '깁니다'}`
      );
    }
    lines.push(
      `${a.name} 쪽은 ${b.name} 쪽보다 ${differences.length ? `${differences.join('. ')}.` : `작업 수가 ${a.n}건 대 ${b.n}건입니다.`} 문제 작업 비율은 ${formatRate(a.problem_rate)}와 ${formatRate(b.problem_rate)}입니다.`
    );
    const first_pair = eligible.filter(firstReviewComparable).slice(0, 2);
    const coverage_pair = eligible.filter(coverageComparable).slice(0, 2);
    if (first_pair.length === 2) {
      const [x, y] = first_pair;
      lines.push(
        `첫 리뷰 바로 통과율은 ${x.name} ${formatRate(x.first_review.rate)}, ${y.name} ${formatRate(y.first_review.rate)}입니다.`
      );
    } else if (
      eligible.some(
        (/** @type {any} */ group) => group.first_review?.inferred > 0
      )
    ) {
      lines.push('첫 리뷰 값은 추정이 섞여 견주지 않았습니다.');
    }
    if (coverage_pair.length === 2) {
      const [x, y] = coverage_pair;
      lines.push(
        `스펙 충족률은 ${x.name} ${formatRate(x.coverage.rate)}, ${y.name} ${formatRate(y.coverage.rate)}입니다.`
      );
    }
    if (
      (first_pair.length === 2 &&
        reviewersDiffer(
          first_pair[0].first_review.reviewers,
          first_pair[1].first_review.reviewers
        )) ||
      (coverage_pair.length === 2 &&
        reviewersDiffer(
          coverage_pair[0].coverage.reviewers,
          coverage_pair[1].coverage.reviewers
        ))
    ) {
      lines.push('리뷰어가 달라 품질 수치에 리뷰어 차이가 섞여 있습니다.');
    }
    const overlap = Math.max(
      0,
      Math.min(a.last_finished_at, b.last_finished_at) -
        Math.max(a.first_finished_at, b.first_finished_at)
    );
    const shorter = Math.min(
      a.last_finished_at - a.first_finished_at,
      b.last_finished_at - b.first_finished_at
    );
    if (shorter > 0 && overlap < shorter / 2) {
      lines.push(
        `두 줄은 쓰인 기간이 거의 겹치지 않아(${formatDateSpan(a.first_finished_at, a.last_finished_at)} 대 ${formatDateSpan(b.first_finished_at, b.last_finished_at)}) 시기와 작업 차이가 섞여 있습니다.`
      );
    }
  } else if (eligible.length === 1) {
    lines.push('견줄 수 있는 그룹이 하나뿐입니다 — 기간을 넓혀 보세요.');
  }
  for (const key of PROBLEM_KEYS) {
    const count = summary.problems?.[key] || 0;
    if (summary.problem_count > 0 && count >= summary.problem_count / 2) {
      lines.push(
        `문제 작업 ${summary.problem_count}건 중 ${count}건이 ${PROBLEM_LABELS[key]}입니다.`
      );
    }
  }
  if (summary.unobserved_count > 0) {
    lines.push(
      `실행 기록이 없는 작업 ${summary.unobserved_count}건은 어떤 모델로 돌았는지 알 수 없어 순위에서 뺐습니다.`
    );
  }
  if (
    summary.duration_ms?.median != null &&
    summary.duration_ms?.mean > summary.duration_ms.median * 2
  ) {
    lines.push(
      '평균 시간이 중앙값의 2배를 넘어 몇몇 긴 작업이 평균을 끌어올리고 있습니다.'
    );
  }
  lines.push(
    `${group_by === 'preset' ? '프리셋' : '구현 모델'}마다 맡은 작업이 달라 차이에 작업 차이가 섞여 있습니다.`
  );
  return lines;
}
