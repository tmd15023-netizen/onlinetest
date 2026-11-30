const APP = {
  name: "온코드랩",
  examHall: "온라인 시험장",
  category: "AI 프롬프트 활용능력 1급",
};

const EXAM_GRADES = ["AI 프롬프트 활용능력 1급", "AI 프롬프트 활용능력 2급"];

function examGradeLabel(category) {
  const raw = String(category || "").trim();
  return raw || EXAM_GRADES[0];
}

function examGradeShort(category) {
  const raw = String(category || "");
  if (/2급/.test(raw)) return "2급";
  if (/1급/.test(raw)) return "1급";
  return raw ? "기타" : "1급";
}

function examGradeClass(category) {
  const short = examGradeShort(category);
  if (short === "2급") return "grade-2";
  if (short === "1급") return "grade-1";
  return "grade-other";
}

const NOTICES = [
  {
    id: "n1",
    pinned: true,
    title: "핵심만 콕! [초압축 요약집] 요약집",
    date: "2026. 5. 26.",
    body: "AI 프롬프트 활용능력 1급 핵심 개념을 한 장으로 정리한 초압축 요약집을 배포합니다. 시험 직전 점검용으로 활용해 주세요.",
  },
  {
    id: "n3",
    pinned: false,
    title: "학습 성취도 기능이 추가 되었습니다.",
    date: "2026. 5. 19.",
    body: "응시 결과를 바탕으로 최고 점수, 평균 점수, 오답 유형을 한눈에 확인할 수 있습니다.",
  },
  {
    id: "n4",
    pinned: false,
    title: "모의고사 2회차가 공개되었습니다.",
    date: "2026. 5. 12.",
    body: "실전 감각을 위한 2회차 모의고사가 추가되었습니다. 1회차와 중복되지 않는 문항으로 구성했습니다.",
  },
];

const EXAMS = [
  {
    id: "mock-1",
    title: "2026년 온코드랩 AI-POT 1급 모의고사 1회차",
    desc: "2026년 온코드랩 AI-POT 1급 모의고사 1회차(기출복원문제) 실습문제를 제외한 1~35번 문항",
    category: APP.category,
    questionCount: 35,
    minutes: 40,
    tag: "모의고사",
    seed: 20261,
    demoBest: 64,
  },
  {
    id: "mock-2",
    title: "2026년 온코드랩 AI-POT 1급 모의고사 2회차",
    desc: "2026년 온코드랩 AI-POT 1급 모의고사 2회차(기출복원문제) 실습문제를 제외한 1~35번 문항",
    category: APP.category,
    questionCount: 35,
    minutes: 40,
    tag: "모의고사",
    seed: 20262,
    demoBest: 92,
  },
  {
    id: "sample-a",
    title: "AI-POT(AI 프롬프트활용능력) 1급 샘플문제(A형)",
    desc: "한국생산성본부 공개문제 실습문제를 제외한 1~35번 문항",
    category: APP.category,
    questionCount: 35,
    minutes: 40,
    tag: "샘플문제",
    seed: 101,
    demoBest: 57,
  },
  {
    id: "sample-b",
    title: "AI-POT(AI 프롬프트활용능력) 1급 샘플문제(B형)",
    desc: "한국생산성본부 공개문제 실습문제를 제외한 1~35번 문항",
    category: APP.category,
    questionCount: 35,
    minutes: 40,
    tag: "샘플문제",
    seed: 202,
    demoBest: 73,
  },
];

if (typeof module !== "undefined" && module.exports) {
  module.exports = { APP, NOTICES, EXAMS, EXAM_GRADES, examGradeLabel, examGradeShort, examGradeClass };
}
