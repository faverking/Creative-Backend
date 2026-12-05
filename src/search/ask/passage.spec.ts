import { TargetType } from '../../common/enums/target-type.enum';
import { excerpt, indexTerms, sourcePassages } from './passage';

describe('Chinese public evidence', () => {
  const source = {
    targetType: TargetType.ARTICLE,
    targetId: 'unused',
    title: '公告',
    summary: '',
    authors: [],
  };

  it('preserves visible HTML, entities and plain-text paragraphs without URL attributes or scripts', () => {
    const content =
      '<p>回放 &amp; 音轨</p><script>secret</script><style>.private{}</style><p><a href="secret">修好</a><br>可用了</p>';
    const body = [...sourcePassages({ ...source, content })].filter((p) => p.field === 'content');
    expect(body.map((p) => p.text)).toEqual(['回放 & 音轨', '修好', '可用了']);
    expect([...sourcePassages({ ...source, content: '首行\n\n末行' })].at(-1)?.position).toBe(2);
  });

  it('indexes the end of a long unbroken paragraph, including matches across a split', () => {
    const content = '序'.repeat(238) + '修复回放重影' + '后'.repeat(300) + '双声道';
    const body = [...sourcePassages({ ...source, content })].filter((p) => p.field === 'content');
    expect(body.some((p) => p.text.includes('修复回放重影'))).toBe(true);
    expect(indexTerms(body.at(-1)!.text)).toContain('声道');
    expect(excerpt(body.at(-1)!.text, ['双声道'])).toContain('双声道');
  });
});
