import { expect, it } from 'vitest';
import { rasterScale } from '@/lib/pdf';
import { pageName, pdfSections } from '@/lib/pdf-meta';
import { buildBundle, DEFAULT_CONTEXT } from '@/lib/context';

// The client half of PDF import. Storage is the Worker's (tests/worker-api-files.test.ts).

it('creates 149 tall sections with page text and stable page references; bounds invalid dimensions', () => {
  const sections = pdfSections('doc','Examples.pdf',Array.from({length:149},(_,i) => ({width:595,height:842,text:`Question ${i+1}`})));
  expect(sections).toHaveLength(149); expect(sections[148].pdf?.page).toBe(149); expect(sections[0].minHeight).toBe(1948);
  expect(() => pdfSections('doc','x',[])).toThrow(); expect(() => pdfSections('doc','x',[{width:0,height:1,text:''}])).toThrow();
  const inputs = sections.slice(0,2).map((data,i) => ({id:`s${i}`,data:{...data,order:i,createdAt:0},notes:[],lastActivity:0,render:{base64:'AAAA',width:1376,height:1948}}));
  const bundle = buildBundle({title:'Examples',sections:inputs},{...DEFAULT_CONTEXT,scope:'sections',sectionIds:['s1']});
  const md = bundle.files.find(f => f.path === 'notebook.md')!.text!;
  expect(md).toContain('Examples.pdf · page 2'); expect(md).toContain('Question 2'); expect(md).not.toContain('Question 1');
  expect(bundle.files.some(f => f.path.startsWith('renders/'))).toBe(true);
  expect(buildBundle({title:'Examples',sections:inputs,maxBytes:40},DEFAULT_CONTEXT).error).toBeTruthy();
});
it('names an imported page by its place, and keeps a title you gave it', () => {
  const [page] = pdfSections('doc','seed.pdf',[{width:595,height:842,text:''}]);
  expect(page.title).toBe('1');
  expect([pageName(page,0),pageName(page,4)]).toEqual(['Page 1','Page 5']);
  expect(pageName({...page,title:'Seven bridges'},0)).toBe('Seven bridges');
  expect(pageName({title:'1984'},0)).toBe('1984');
});
it('renders PDF pages at screen density, capped for iPad canvas limits', () => {
  expect(rasterScale({height:1948},1)).toBe(1); expect(rasterScale({height:1948},2)).toBe(2); expect(rasterScale({height:1948},3)).toBe(2);
  const tall = {height:1376*8}; expect(1376*tall.height*rasterScale(tall,2)**2).toBeLessThanOrEqual(16_000_000);
});
