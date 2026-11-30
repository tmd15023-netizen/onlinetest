const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { correctQuestions, EXAM_IDS, REVISION } = require("../exam-corrections");
const { gradeQuestion } = require("../js/question");

function fixture(form) {
  const questions = Array.from({ length: 40 }, (_, i) => ({ no: i + 1, q: "既存の問題", type: "mcq", choices: ["a", "b", "c", "d"], answer: 3, images: ["/media/original.png"] }));
  const stems = form === 0
    ? { 13: "창의성을 제어", 20: "스테이블 디퓨전에서 설정한 값", 22: "AIPRM을 사용하여 프롬프트를 연계", 25: "단축 메뉴 명령", 27: "학습 데이터에 포함된 저작권", 35: "공통으로 들어갈" }
    : { 6: "다음 보기에서 설명", 10: "특정 대상을 제외", 32: "저해상도 이미지를 고해상도로", 33: "다음 보기에서 설명", 34: "다음 보기에서 설명" };
  for (const [no, q] of Object.entries(stems)) questions[no - 1].q = q;
  if (form === 1) questions[5].choices[2] = "생산적 적대 신경망(GAN)";
  for (let i = 30; i < 40; i++) Object.assign(questions[i], { type: "short", choices: [], answer: String(i) });
  questions[32].answer = form === 0 ? "SEED, seed, Seed" : "달리, DALL-E";
  return { id: EXAM_IDS[form], title: `AI-POT 2급 ${form ? "B" : "A"}형`, questions };
}

test("restores official choices and accepted answers without altering unrelated data", () => {
  for (const form of [0, 1]) {
    const exam = fixture(form);
    const before = structuredClone(exam);
    const result = correctQuestions(exam);
    assert.deepEqual(exam, before);
    assert.equal(result.questions.length, 40);
    result.questions.forEach((question, i) => {
      assert.deepEqual(question.images, exam.questions[i].images);
      if (!result.changed.includes(i + 1)) assert.deepEqual(question, exam.questions[i]);
    });
    const multi = result.questions[form ? 9 : 12];
    assert.equal(multi.choices.length, 12);
    assert.equal(multi.choiceLabels[11], "⑫");
    assert.equal(multi.answer, 3);
    assert.equal(multi.multi, false);
    assert.ok(gradeQuestion(multi, 3));
    assert.ok(!gradeQuestion(multi, 7));
    if (!form) {
      assert.ok(gradeQuestion(result.questions[34], "FINE-TUNING"));
      assert.ok(gradeQuestion(result.questions[34], "Fine-tuning"));
      assert.equal(result.questions[32].answer, exam.questions[32].answer);
      assert.ok(result.questions[21].q.endsWith("고르시오."));
      assert.ok(result.questions[24].q.endsWith("고르시오."));
    } else {
      for (const answer of ["Multi-modal Prompt", "Muti-modal", "멀티모달"]) assert.ok(gradeQuestion(result.questions[33], answer));
      assert.ok(gradeQuestion(result.questions[32], "DALL·E"));
      assert.equal(result.questions[5].choices[2], "생성적 적대 신경망(GAN)");
    }
    assert.deepEqual(correctQuestions({ ...exam, questions: result.questions }).questions, result.questions);
  }
});

test("rejects a different exam or unexpected question before any write", () => {
  assert.throws(() => correctQuestions({ ...fixture(0), id: "other" }));
  const exam = fixture(0);
  exam.questions[12].q = "수정된 다른 문제";
  assert.throws(() => correctQuestions(exam));
});

test("database repair backs up before update, checks concurrency and is idempotent", async () => {
  const context = { require: name => require(name.startsWith("./") ? "../" + name.slice(2) : name), module: { exports: {} }, __dirname: require("node:path").resolve(__dirname, ".."), process, console, Buffer, setTimeout };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(require.resolve("../db"), "utf8"), context);
  context.ensureMongo = async () => {};
  context.mongoReady = () => true;
  context.exam = { ...fixture(0), _id: "test-only", contentRepairs: [] };
  context.events = [];
  vm.runInContext(`
    Exam.findOne = () => ({ lean: async () => exam });
    ExamRepairBackup.updateOne = async (filter, update) => { events.push("backup"); if (!update.$setOnInsert.original) throw Error("No backup"); };
    Exam.findOneAndUpdate = (filter, update) => ({ lean: async () => {
      events.push("write");
      if (filter.questions !== exam.questions || filter.contentRepairs.$ne !== "${REVISION}") throw Error("No concurrency guard");
      if (failWrite) return null;
      exam = { ...exam, ...update.$set, contentRepairs: [update.$addToSet.contentRepairs] };
      return exam;
    } });
  `, context);
  context.failWrite = false;
  const result = await context.module.exports.applyOfficialExamCorrection(EXAM_IDS[0]);
  assert.equal(result.backedUp, true);
  assert.deepEqual([...context.events], ["backup", "write"]);
  assert.equal((await context.module.exports.applyOfficialExamCorrection(EXAM_IDS[0])).alreadyApplied, true);
  assert.equal(context.events.length, 2);
  context.exam = { ...fixture(0), _id: "test-only", contentRepairs: [] };
  context.failWrite = true;
  await assert.rejects(context.module.exports.applyOfficialExamCorrection(EXAM_IDS[0]), /다른 곳에서 변경/);
  assert.equal(context.exam.contentRepairs.length, 0);
});
