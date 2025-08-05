import { Context, Schema, h, Session, Logger } from 'koishi'
import * as path from 'path'
import { mkdir, rm, writeFile, readFile, rename } from 'fs/promises'
import { Recipe } from 'muhammara'
import Puppeteer from 'koishi-plugin-puppeteer'


export const name = 'image-packer'

export const inject = {
  required: ['http', 'puppeteer'],
}

const logger = new Logger(name)

export interface Config {
  supportedGroups: string[]
  tempDir: string
  defaultPassword?: string
  debug: boolean
}

export const Config: Schema<Config> = Schema.intersect([
  Schema.object({
    supportedGroups: Schema.array(String).role('table').description('机器人被允许发送 PDF 的群组白名单。'),
    defaultPassword: Schema.string().role('secret').description('（可选）为 PDF 文件设置一个默认密码。'),
  }).description('基本设置'),
  Schema.object({
    tempDir: Schema.string().description('用于存放临时文件的目录。').default('./data/temp/image-packer'),
    debug: Schema.boolean().description('是否在控制台输出详细的调试日志。').default(false),
  }).description('高级设置'),
])

export function apply(ctx: Context, config: Config) {
  ctx.on('ready', async () => {
    try {
      await mkdir(path.resolve(ctx.app.baseDir, config.tempDir), { recursive: true })
    } catch (error) {
      logger.error('创建临时目录失败:', error)
    }
  })

  //  createPdf 函数
  async function createPdf(images: { path: string, width: number, height: number }[], outputPath: string, password?: string): Promise<void> {
    const recipe = new Recipe('new', outputPath, { version: 1.6 });
    for (const image of images) {
      recipe.createPage(image.width, image.height).image(image.path, 0, 0).endPage();
    }
    if (password) {
      recipe.encrypt({ userPassword: password, ownerPassword: password });
    }
    recipe.endPDF();
  }

  //  command 定义
  ctx.command('图片打包 [target:string]', '将收到的图片打包成 PDF')
    .option('password', '-s <password:string>')
    .action(async ({ session, options }, target) => {
      let elementsToParse: readonly h[]
      if (session.quote) {
        elementsToParse = session.quote.elements
      } else {
        elementsToParse = session.elements
      }
      
      const imageElements = elementsToParse.filter(el => el.type === 'img')
      if (imageElements.length === 0) { return '我没有在你的消息或你引用的消息中找到任何图片。' }

      if (config.debug) logger.info(`任务启动，检测到 ${imageElements.length} 张图片。`)

      //  cleanTarget 逻辑
      let cleanTarget: string = undefined;
      if (target) {
        cleanTarget = target.replace(/<img[^>]*>/g, '').trim();
      }
      
      if (cleanTarget === '图片打包') {
        cleanTarget = undefined;
      }
      
      //  targetChannelId, isSendingToGroup, senderName 
      let targetChannelId: string = undefined;
      let isSendingToGroup = false;
      let senderName = session.author.name || session.username;

      if (session.isDirect) {
        if (cleanTarget) {
          isSendingToGroup = true;
          for (const [index, groupId] of config.supportedGroups.entries()) {
            if (cleanTarget === (index + 1).toString() || cleanTarget === groupId) { targetChannelId = groupId; break; }
            try {
              const guild = await session.bot.getGuild(groupId);
              if (guild.name === cleanTarget) { targetChannelId = groupId; break; }
            } catch {}
          }
          if (!targetChannelId) {
            return `操作失败：找不到目标 "${cleanTarget}"，请使用 "支持群组" 指令查看可用列表。`;
          }
          try {
            const memberInfo = await session.bot.getGuildMember(targetChannelId, session.userId);
            if (memberInfo?.name && memberInfo.name.length > 0) {
              senderName = memberInfo.name;
            } else if (memberInfo?.nick && memberInfo.nick.length > 0) {
              senderName = memberInfo.nick;
            }
          } catch (error) {
             if (config.debug) logger.warn(`(私聊中) 获取目标群昵称失败: ${error.message}`);
          }
        } 
        else {
          isSendingToGroup = false;
          targetChannelId = session.channelId;
        }
      } 
      else {
        isSendingToGroup = true;
        targetChannelId = session.guildId;
        
        if (!config.supportedGroups.includes(targetChannelId)) {
          if(config.debug) logger.warn(`操作被拒绝：群聊 ${targetChannelId} 不在支持的列表中。`);
          return '本群聊未启用图片打包功能。';
        }
        
        try {
          const memberInfo = await session.bot.getGuildMember(session.guildId, session.userId);
          if (memberInfo?.name && memberInfo.name.length > 0) {
            senderName = memberInfo.name;
          } else if (memberInfo?.nick && memberInfo.nick.length > 0) {
            senderName = memberInfo.nick;
          }
        } catch (error) {
          if (config.debug) {
            logger.warn(`主动获取群成员信息失败, 将使用全局昵称. GuildID: ${session.guildId}, UserID: ${session.userId}, Error: ${error.message}`);
          }
        }
      }

      const safeSid = session.sid.replace(/:/g, '_')
      const workDir = path.resolve(ctx.app.baseDir, config.tempDir, `session-${safeSid}-${Date.now()}`)
      
      try {
        await mkdir(workDir, { recursive: true })

        if (config.debug) logger.info(`创建临时目录: ${workDir}`)
        await session.send('收到图片，正在处理，请稍候...')

        const processedImages: { path: string, width: number, height: number }[] = [];
        for (const [index, element] of imageElements.entries()) {
            const imageUrl = element.attrs.src;
            const page = await ctx.puppeteer.page();
            try {
                
                if (config.debug) logger.info(`[${index + 1}/${imageElements.length}] 正在处理图片: ${imageUrl.slice(0, 100)}...`);
                const arrayBuffer = await ctx.http.get(imageUrl, { responseType: 'arraybuffer' });
                const imagePath = path.resolve(workDir, `${index}.jpeg`);
                await writeFile(imagePath, Buffer.from(arrayBuffer));
                const dataUri = `data:image/jpeg;base64,${Buffer.from(arrayBuffer).toString('base64')}`;
                await page.setContent(`<img src="${dataUri}" />`);
                const dimensions = await page.evaluate(() => {
                    const img = document.querySelector('img');
                    return { width: img.naturalWidth, height: img.naturalHeight };
                });
                if (dimensions.width > 0 && dimensions.height > 0) {
                    processedImages.push({ path: imagePath, ...dimensions });
                } else { throw new Error('获取到的图片尺寸无效'); }
            } catch (error) {
                logger.error(`处理第 ${index + 1} 张图片时发生错误。`, error);
                await session.send(`第 ${index + 1} 张图片处理失败，已跳过。`);
            } finally { await page.close(); }
        }
        if (processedImages.length === 0) { return '所有图片都处理失败了，任务取消。' }
        
        
        if (config.debug) logger.info(`图片处理完成，成功 ${processedImages.length} 张。开始生成 PDF。`);
        
        const now = new Date();
        const year = now.getFullYear();
        const month = (now.getMonth() + 1).toString().padStart(2, '0');
        const day = now.getDate().toString().padStart(2, '0');
        const hour = now.getHours().toString().padStart(2, '0');
        const minute = now.getMinutes().toString().padStart(2, '0');
        const finalPdfName = `${year}${month}${day}${hour}${minute}_pack.pdf`;
        const tempPdfPath = path.resolve(workDir, `temp.pdf`);
        const finalPdfPath = path.resolve(workDir, finalPdfName);

        const passwordToUse = options.password || config.defaultPassword
        
        await createPdf(processedImages, tempPdfPath, passwordToUse)

        if (config.debug) logger.info(`PDF 已生成到临时路径: ${tempPdfPath}`);
        await rename(tempPdfPath, finalPdfPath)

        if (config.debug) logger.info(`PDF 已重命名为最终名称: ${finalPdfPath}`);

        const pdfBuffer = await readFile(finalPdfPath)
        const fileElement = h.file(pdfBuffer, 'application/pdf', { title: finalPdfName })
        

        if (config.debug) logger.info(`准备发送文件 "${finalPdfName}" 到目标 ${isSendingToGroup ? '群聊' : '私聊'}: ${targetChannelId}`);
        
        let messageToSend: h[]
        if (isSendingToGroup) {
          messageToSend = [h('p', `${senderName} 通过机器人分享了一个文件：`), fileElement]
          await session.bot.sendMessage(targetChannelId, messageToSend)
        } else {
          messageToSend = [h('p', '您的图片已打包完成：'), fileElement]
          await session.send(messageToSend)
        }
        return

      } catch (error) {
        logger.error('任务执行过程中发生未捕获的错误:', error)
        return '处理过程中发生未知错误，请联系管理员查看后台日志。'
      } finally {
        if (workDir) {
            
            if (config.debug) logger.info(`任务结束，清理临时目录: ${workDir}`);
            await rm(workDir, { recursive: true, force: true })
        }
      }
    })

  //  支持群组 命令
  ctx.command('支持群组', '查看机器人支持发送 PDF 的群组列表')
    .action(async ({ session }) => {

      if (!config.supportedGroups || config.supportedGroups.length === 0) {
        return '目前没有配置任何可支持的群组。'
      }
      let response = '我目前可以将文件发送到以下群组 (可通过序号或群名选择)：\n'
      const listItems: string[] = []
      for (const [index, groupId] of config.supportedGroups.entries()) {
        try {
          const guild = await session.bot.getGuild(groupId)
          listItems.push(`${index + 1}. ${guild.name} (${groupId})`)
        } catch (error) {
          listItems.push(`${index + 1}. (无法获取群聊信息) (${groupId})`)
        }
      }
      response += listItems.join('\n')
      return response
    })
}